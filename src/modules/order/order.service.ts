import { ObjectId, MongoServerError } from "mongodb";
import { client } from "../../config/db.ts";
import { cartCollection } from "../cart/cart.model.ts";
import type { CartItemResponse, CartWarning } from "../cart/cart.model.ts";
import cartService from "../cart/cart.service.ts";
import { productCollection } from "../product/product.model.ts";
import { paymentCollection } from "../payment/payment.model.ts";
import {
    orderCollection,
    type CreateOrderInput,
    type OrderRecord,
    type OrderItemSnapshot,
} from "./order.model.ts";
import {
    assertStripeConfigured,
    buildSessionEvidence,
    createCombinedCheckoutSession,
    findCheckoutSessionByCheckoutId,
    hasDeterministicExpiryPassed,
    isWithinIdempotencyProbeWindow,
    isWithinSafeStripeCreationWindow,
    probeCheckoutSessionCreation,
    retrieveExistingCheckoutSession,
    verifyStripeSessionForCheckout,
    type StripeSessionEvidence,
} from "../stripe/stripe-checkout.service.ts";
import { webhookEventCollection } from "../stripe/webhook.model.ts";

const DELIVERY_FEE_MINOR = 6000;

interface CheckoutSummary {
    subtotalMinor: number;
    discountMinor: number;
    deliveryFeeMinor: number;
    totalMinor: number;
}

interface ActiveCheckoutMetadata {
    checkoutId: string;
    orderId: string;
}

export class OrderServiceError extends Error {
    statusCode: number;
    code?: string;
    warnings?: CartWarning[];
    summary?: CheckoutSummary;
    activeCheckout?: ActiveCheckoutMetadata;

    constructor(
        statusCode: number,
        message: string,
        code?: string,
        warnings?: CartWarning[],
        summary?: CheckoutSummary,
        activeCheckout?: ActiveCheckoutMetadata,
    ) {
        super(message);
        this.statusCode = statusCode;
        this.code = code;
        this.warnings = warnings;
        this.summary = summary;
        this.activeCheckout = activeCheckout;
    }
}

function requiredText(value: unknown, fieldName: string, maxLength: number) {
    if (
        typeof value !== "string" ||
        !value.trim() ||
        value.trim().length > maxLength
    ) {
        throw new OrderServiceError(400, `Invalid ${fieldName}.`);
    }

    return value.trim();
}

function buildCheckoutResponse(
    orders: OrderRecord[],
    reused: boolean,
    checkoutUrl?: string | null,
    recoveryRequired?: boolean,
) {
    const firstOrder = orders[0];

    if (!firstOrder) {
        throw new OrderServiceError(500, "Unable to create order.");
    }

    return {
        reused,
        data: {
            checkoutId: firstOrder.checkoutId,
            orders: orders.map(({ _id, ...order }) => ({
                id: _id.toString(),
                ...order,
            })),
            totalMinor: orders.reduce(
                (total, order) => total + order.totalMinor,
                0,
            ),
            ...(checkoutUrl ? { checkoutUrl } : {}),
            ...(recoveryRequired ? { recoveryRequired: true } : {}),
        },
    };
}

function isPayableStripeGroup(
    orders: OrderRecord[],
    expectedSessionId: string,
) {
    return (
        orders.length > 0 &&
        orders.every(
            (order) =>
                order.paymentMethod === "STRIPE" &&
                order.paymentStatus === "UNPAID" &&
                order.stockState === "RESERVED" &&
                order.orderStatus !== "CANCELLED" &&
                order.stripeSessionId === expectedSessionId,
        )
    );
}

async function buildPaymentStatusResponse(orders: OrderRecord[]) {
    const firstOrder = orders[0];
    if (!firstOrder) {
        throw new OrderServiceError(404, "Order not found.");
    }

    const chargePayments = await paymentCollection
        .find({
            checkoutId: firstOrder.checkoutId,
            type: "CHARGE",
        })
        .toArray();

    const paidPayment = chargePayments.find(
        (payment) => payment.status === "PAID",
    );

    return {
        checkoutId: firstOrder.checkoutId,
        orders: orders.map(({ _id, ...order }) => ({
            id: _id.toString(),
            ...order,
        })),
        orderStatus: firstOrder.orderStatus,
        paymentStatus: firstOrder.paymentStatus,
        stockState: firstOrder.stockState,
        stripeSessionId: firstOrder.stripeSessionId ?? null,
        stripeCreationState: firstOrder.stripeCreationState ?? null,
        transactionId: paidPayment?.transactionId ?? null,
        paidAt: paidPayment ? paidPayment.updatedAt.toISOString() : null,
    };
}

function isWebhookEventIdDuplicateError(error: unknown) {
    return (
        error instanceof MongoServerError &&
        error.code === 11000 &&
        Boolean(
            error.keyPattern?.eventId ||
                String(error.message).includes("eventId"),
        )
    );
}

function assertCheckoutEvidenceMatchesOrders(
    checkoutId: string,
    checkoutOrders: OrderRecord[],
    evidence: StripeSessionEvidence,
) {
    const expectedTotalMinor = checkoutOrders.reduce(
        (sum, order) => sum + order.totalMinor,
        0,
    );

    if (
        evidence.checkoutId !== checkoutId ||
        evidence.currency !== "bdt" ||
        evidence.amountTotal !== expectedTotalMinor ||
        !evidence.customerId ||
        !checkoutOrders.every(
            (order) => order.customerId.toString() === evidence.customerId,
        )
    ) {
        throw new OrderServiceError(
            400,
            "Stripe session evidence does not match checkout group.",
        );
    }
}

async function validatePendingChargeAllocations(
    checkoutOrders: OrderRecord[],
    session: import("mongodb").ClientSession,
) {
    const firstOrder = checkoutOrders[0];
    if (!firstOrder) {
        throw new OrderServiceError(404, "Checkout orders not found.");
    }

    const chargePayments = await paymentCollection
        .find(
            {
                checkoutId: firstOrder.checkoutId,
                provider: "STRIPE",
                type: "CHARGE",
                status: "PENDING",
            },
            { session },
        )
        .toArray();

    if (chargePayments.length !== checkoutOrders.length) {
        throw new OrderServiceError(
            500,
            "Payment allocation count mismatch.",
        );
    }

    for (const order of checkoutOrders) {
        const allocation = chargePayments.find((payment) =>
            payment.orderId.equals(order._id),
        );
        if (
            !allocation ||
            allocation.amountMinor !== order.totalMinor ||
            allocation.currency !== order.currency ||
            !allocation.customerId.equals(order.customerId)
        ) {
            throw new OrderServiceError(
                500,
                "Payment allocation mismatch.",
            );
        }
    }
}

async function releaseStripeReservations(
    checkoutId: string,
    evidence: StripeSessionEvidence | null,
    webhookEvent?: { eventId: string; type: string },
): Promise<{ duplicate?: boolean; alreadyReleased?: boolean }> {
    if (evidence) {
        if (
            evidence.status !== "expired" ||
            evidence.paymentStatus === "paid"
        ) {
            throw new OrderServiceError(
                400,
                "Only confirmed unpaid expired sessions may release reservations.",
            );
        }
    }

    const expectedSessionId = evidence?.sessionId ?? null;
    const session = client.startSession();
    try {
        return await session.withTransaction(async () => {
            const now = new Date();
            const checkoutOrders = await orderCollection
                .find({ checkoutId }, { session })
                .sort({ _id: 1 })
                .toArray();

            if (checkoutOrders.length === 0) {
                throw new OrderServiceError(404, "Checkout orders not found.");
            }

            if (evidence) {
                assertCheckoutEvidenceMatchesOrders(
                    checkoutId,
                    checkoutOrders,
                    evidence,
                );
            }

            if (webhookEvent) {
                await webhookEventCollection.insertOne(
                    {
                        eventId: webhookEvent.eventId,
                        type: webhookEvent.type,
                        orderId: checkoutOrders[0]?._id,
                        processedAt: now,
                    },
                    { session },
                );
            }

            if (
                checkoutOrders.every((order) => order.stockState === "RESTORED")
            ) {
                const sessionMatches = checkoutOrders.every((order) =>
                    expectedSessionId === null
                        ? order.stripeSessionId === null
                        : order.stripeSessionId === expectedSessionId ||
                          order.stripeSessionId === null,
                );
                if (!sessionMatches) {
                    throw new OrderServiceError(
                        409,
                        "Checkout session ID mismatch on restored orders.",
                    );
                }
                return { alreadyReleased: true };
            }

            const eligibleToRelease = checkoutOrders.every(
                (order) =>
                    order.paymentMethod === "STRIPE" &&
                    order.paymentStatus === "UNPAID" &&
                    order.stockState === "RESERVED" &&
                    (expectedSessionId === null
                        ? order.stripeSessionId === null
                        : order.stripeSessionId === expectedSessionId ||
                          order.stripeSessionId === null),
            );

            if (!eligibleToRelease) {
                throw new OrderServiceError(
                    409,
                    "Checkout group is not eligible for reservation release.",
                );
            }

            await validatePendingChargeAllocations(checkoutOrders, session);

            const releaseResult = await orderCollection.updateMany(
                {
                    checkoutId,
                    paymentMethod: "STRIPE",
                    paymentStatus: "UNPAID",
                    stockState: "RESERVED",
                },
                {
                    $set: {
                        stockState: "RESTORED",
                        orderStatus: "CANCELLED",
                        paymentStatus: "FAILED",
                        ...(expectedSessionId
                            ? {
                                  stripeSessionId: expectedSessionId,
                                  stripeCreationState: "CREATED" as const,
                              }
                            : { stripeCreationState: "FAILED" as const }),
                        ...(evidence?.expiresAt
                            ? { reservationExpiresAt: evidence.expiresAt }
                            : {}),
                        updatedAt: now,
                    },
                },
                { session },
            );

            if (releaseResult.modifiedCount !== checkoutOrders.length) {
                throw new OrderServiceError(
                    409,
                    "Partial order update during reservation release.",
                );
            }

            for (const order of checkoutOrders) {
                for (const item of order.items) {
                    const productUpdate = await productCollection.updateOne(
                        { _id: item.productId, storeId: order.storeId },
                        {
                            $inc: { stock: item.qty },
                            $set: { updatedAt: now },
                        },
                        { session },
                    );

                    if (productUpdate.modifiedCount !== 1) {
                        throw new OrderServiceError(
                            500,
                            "Product missing during stock restoration.",
                        );
                    }
                }
            }

            const paymentUpdate = await paymentCollection.updateMany(
                {
                    checkoutId,
                    provider: "STRIPE",
                    type: "CHARGE",
                    status: "PENDING",
                },
                {
                    $set: {
                        status: "FAILED",
                        updatedAt: now,
                    },
                },
                { session },
            );

            if (paymentUpdate.modifiedCount !== checkoutOrders.length) {
                throw new OrderServiceError(
                    500,
                    "Payment allocation mismatch during reservation release.",
                );
            }

            return {};
        });
    } catch (error) {
        if (webhookEvent && isWebhookEventIdDuplicateError(error)) {
            const existingEvent = await webhookEventCollection.findOne({
                eventId: webhookEvent.eventId,
            });
            if (existingEvent) {
                return { duplicate: true };
            }
        }
        throw error;
    } finally {
        await session.endSession();
    }
}

async function fulfillStripeCheckoutGroup(
    checkoutId: string,
    params: {
        evidence: StripeSessionEvidence;
        webhookEvent?: { eventId: string; type: string };
    },
): Promise<{
    duplicate?: boolean;
    alreadyFulfilled?: boolean;
    orders: OrderRecord[];
}> {
    const { evidence } = params;

    if (
        evidence.status !== "complete" ||
        evidence.paymentStatus !== "paid"
    ) {
        throw new OrderServiceError(
            400,
            "Stripe session is not confirmed paid for fulfillment.",
        );
    }

    if (!evidence.paymentIntentId || !evidence.paymentIntentId.trim()) {
        throw new OrderServiceError(
            400,
            "Missing Stripe Payment Intent ID for fulfillment.",
        );
    }

    const paymentIntentId = evidence.paymentIntentId.trim();
    const session = client.startSession();
    try {
        return await session.withTransaction(async () => {
            const now = new Date();
            const checkoutOrders = await orderCollection
                .find({ checkoutId }, { session })
                .sort({ _id: 1 })
                .toArray();

            if (checkoutOrders.length === 0) {
                throw new OrderServiceError(404, "Checkout orders not found.");
            }

            assertCheckoutEvidenceMatchesOrders(
                checkoutId,
                checkoutOrders,
                evidence,
            );

            if (params.webhookEvent) {
                await webhookEventCollection.insertOne(
                    {
                        eventId: params.webhookEvent.eventId,
                        type: params.webhookEvent.type,
                        orderId: checkoutOrders[0]?._id,
                        processedAt: now,
                    },
                    { session },
                );
            }

            if (
                checkoutOrders.every(
                    (order) =>
                        order.paymentMethod === "STRIPE" &&
                        order.paymentStatus === "PAID" &&
                        order.stockState === "FINALIZED",
                )
            ) {
                const sessionMatches = checkoutOrders.every(
                    (order) => order.stripeSessionId === evidence.sessionId,
                );
                if (!sessionMatches) {
                    throw new OrderServiceError(
                        409,
                        "Checkout session ID mismatch on finalized orders.",
                    );
                }
                return { alreadyFulfilled: true, orders: checkoutOrders };
            }

            const eligibleToFulfill = checkoutOrders.every(
                (order) =>
                    order.paymentMethod === "STRIPE" &&
                    order.paymentStatus === "UNPAID" &&
                    order.stockState === "RESERVED" &&
                    (order.stripeSessionId === null ||
                        order.stripeSessionId === evidence.sessionId),
            );

            if (!eligibleToFulfill) {
                throw new OrderServiceError(
                    409,
                    "Checkout group is not eligible for fulfillment.",
                );
            }

            await validatePendingChargeAllocations(checkoutOrders, session);

            const orderUpdate = await orderCollection.updateMany(
                {
                    checkoutId,
                    paymentMethod: "STRIPE",
                    paymentStatus: "UNPAID",
                    stockState: "RESERVED",
                },
                {
                    $set: {
                        paymentStatus: "PAID",
                        stockState: "FINALIZED",
                        stripeSessionId: evidence.sessionId,
                        stripeCreationState: "CREATED",
                        ...(evidence.expiresAt
                            ? { reservationExpiresAt: evidence.expiresAt }
                            : {}),
                        updatedAt: now,
                    },
                },
                { session },
            );

            if (orderUpdate.modifiedCount !== checkoutOrders.length) {
                throw new OrderServiceError(
                    409,
                    "Partial order update during Stripe fulfillment.",
                );
            }

            const paymentUpdate = await paymentCollection.updateMany(
                {
                    checkoutId,
                    provider: "STRIPE",
                    type: "CHARGE",
                    status: "PENDING",
                },
                {
                    $set: {
                        status: "PAID",
                        transactionId: paymentIntentId,
                        updatedAt: now,
                    },
                },
                { session },
            );

            if (paymentUpdate.modifiedCount !== checkoutOrders.length) {
                throw new OrderServiceError(
                    500,
                    "Payment allocation mismatch during Stripe fulfillment.",
                );
            }

            const customerId = checkoutOrders[0]?.customerId;
            if (customerId) {
                const cart = await cartCollection.findOne(
                    { customerId },
                    { session },
                );

                if (cart && cart.items.length > 0) {
                    const purchasedItems = checkoutOrders.flatMap(
                        (order) => order.items,
                    );

                    const remainingItems = cart.items
                        .map((cartItem) => {
                            const purchasedQty = purchasedItems
                                .filter(
                                    (item) =>
                                        item.productId.equals(
                                            cartItem.productId,
                                        ) &&
                                        item.cartItemAddedAt.getTime() ===
                                            cartItem.addedAt.getTime(),
                                )
                                .reduce((sum, item) => sum + item.qty, 0);

                            return {
                                ...cartItem,
                                qty: Math.max(0, cartItem.qty - purchasedQty),
                            };
                        })
                        .filter((item) => item.qty > 0);

                    await cartCollection.updateOne(
                        { _id: cart._id },
                        {
                            $set: {
                                items: remainingItems,
                                updatedAt: now,
                            },
                            $unset: { storeId: "" },
                        },
                        { session },
                    );
                }
            }

            const updatedOrders = await orderCollection
                .find({ checkoutId }, { session })
                .sort({ _id: 1 })
                .toArray();

            return { orders: updatedOrders };
        });
    } catch (error) {
        if (params.webhookEvent && isWebhookEventIdDuplicateError(error)) {
            const existingEvent = await webhookEventCollection.findOne({
                eventId: params.webhookEvent.eventId,
            });
            if (existingEvent) {
                const existingOrders = await orderCollection
                    .find({ checkoutId })
                    .sort({ _id: 1 })
                    .toArray();
                return { duplicate: true, orders: existingOrders };
            }
        }
        throw error;
    } finally {
        await session.endSession();
    }
}

const createOrder = async (
    customerIdValue: string,
    input: CreateOrderInput,
) => {
    if (!ObjectId.isValid(customerIdValue)) {
        throw new OrderServiceError(401, "Invalid customer account.");
    }

    const customerId = new ObjectId(customerIdValue);

    const delivery = {
        name: requiredText(input.delivery?.name, "customer name", 100),
        phone: requiredText(input.delivery?.phone, "phone number", 30),
        address: requiredText(input.delivery?.address, "delivery address", 500),
    };

    const idempotencyKey = requiredText(
        input.idempotencyKey,
        "idempotency key",
        128,
    );

    if (input.paymentMethod !== "COD" && input.paymentMethod !== "STRIPE") {
        throw new OrderServiceError(
            400,
            "Payment method must be COD or STRIPE.",
        );
    }

    if (input.paymentMethod === "STRIPE") {
        try {
            assertStripeConfigured();
        } catch {
            throw new OrderServiceError(
                503,
                "Stripe payments are currently unavailable.",
                "STRIPE_NOT_CONFIGURED",
            );
        }
    }

    if (
        !Number.isSafeInteger(input.expectedTotalMinor) ||
        input.expectedTotalMinor < 0
    ) {
        throw new OrderServiceError(400, "Invalid expected total.");
    }

    const session = client.startSession();
    let txResult: { orders: OrderRecord[]; reused: boolean };

    try {
        txResult = await session.withTransaction(async () => {
            const now = new Date();

            const cart = await cartCollection.findOneAndUpdate(
                { customerId },
                {
                    $inc: { checkoutVersion: 1 },
                    $set: { updatedAt: now },
                },
                { returnDocument: "after", session },
            );

            const existingOrders = await orderCollection
                .find({ customerId, idempotencyKey }, { session })
                .toArray();

            if (existingOrders.length > 0) {
                return { orders: existingOrders, reused: true };
            }

            const activeCheckout = await orderCollection.findOne(
                {
                    customerId,
                    paymentMethod: "STRIPE",
                    paymentStatus: "UNPAID",
                    stockState: "RESERVED",
                },
                { session },
            );

            if (activeCheckout) {
                throw new OrderServiceError(
                    409,
                    "You already have a pending checkout.",
                    "ACTIVE_CHECKOUT_EXISTS",
                    undefined,
                    undefined,
                    {
                        checkoutId: activeCheckout.checkoutId,
                        orderId: activeCheckout._id.toString(),
                    },
                );
            }

            if (!cart || cart.items.length === 0) {
                throw new OrderServiceError(
                    400,
                    "Your cart is empty.",
                    "EMPTY_CART",
                );
            }

            const cartData = await cartService.loadCustomerCart(
                customerIdValue,
                session,
            );

            if (cartData.warnings.length > 0) {
                throw new OrderServiceError(
                    409,
                    "Some cart items are unavailable. Please adjust your cart.",
                    "INSUFFICIENT_STOCK",
                    cartData.warnings,
                );
            }

            const storeGroups = new Map<string, CartItemResponse[]>();

            for (const item of cartData.items) {
                if (
                    !Number.isSafeInteger(item.qty) ||
                    item.qty < 1 ||
                    !Number.isSafeInteger(item.priceMinor) ||
                    item.priceMinor <= 0 ||
                    !Number.isSafeInteger(item.effectivePriceMinor) ||
                    item.effectivePriceMinor <= 0 ||
                    !Number.isSafeInteger(item.lineTotalMinor) ||
                    !Number.isSafeInteger(item.lineDiscountMinor) ||
                    (
                        item.discountPriceMinor !== null &&
                        (
                            !Number.isSafeInteger(item.discountPriceMinor) ||
                            item.discountPriceMinor <= 0 ||
                            item.discountPriceMinor >= item.priceMinor
                        )
                    ) ||
                    item.effectivePriceMinor !==
                        (item.discountPriceMinor ?? item.priceMinor)
                ) {
                    throw new OrderServiceError(
                        409,
                        `Invalid quantity or price for ${item.name}.`,
                    );
                }

                const storeItems = storeGroups.get(item.storeId) ?? [];
                storeItems.push(item);
                storeGroups.set(item.storeId, storeItems);
            }

            const deliveryFeeMinor =
                storeGroups.size * DELIVERY_FEE_MINOR;

            const totalMinor = cartData.totalMinor + deliveryFeeMinor;

            if (
                !Number.isSafeInteger(totalMinor) ||
                !Number.isSafeInteger(cartData.discountMinor)
            ) {
                throw new OrderServiceError(400, "Invalid checkout amount.");
            }

            if (totalMinor !== input.expectedTotalMinor) {
                throw new OrderServiceError(
                    409,
                    "Your cart total has changed. Please review the new total.",
                    "TOTAL_CHANGED",
                    undefined,
                    {
                        subtotalMinor: cartData.subtotalMinor,
                        discountMinor: cartData.discountMinor,
                        deliveryFeeMinor,
                        totalMinor,
                    },
                );
            }

            const checkoutId = new ObjectId().toString();
            const createdOrders: OrderRecord[] = [];

            for (const [storeIdString, storeItems] of storeGroups) {
                const storeId = new ObjectId(storeIdString);
                const orderItems: OrderItemSnapshot[] = [];

                let subtotalMinor = 0;
                let discountMinor = 0;

                for (const item of storeItems) {
                    const productId = new ObjectId(item.productId);

                    const cartItem = cart.items.find((cartItem) =>
                        cartItem.productId.equals(productId),
                    );

                    if (!cartItem) {
                        throw new OrderServiceError(409, "Cart item changed.");
                    }

                    const stockUpdate = await productCollection.updateOne(
                        {
                            _id: productId,
                            storeId,
                            isDeleted: false,
                            stock: { $gte: item.qty },
                        },
                        {
                            $inc: { stock: -item.qty },
                            $set: { updatedAt: now },
                        },
                        { session },
                    );

                    if (stockUpdate.modifiedCount !== 1) {
                        throw new OrderServiceError(
                            409,
                            `Stock changed for ${item.name}.`,
                            "INSUFFICIENT_STOCK",
                        );
                    }

                    orderItems.push({
                        productId,
                        name: item.name,
                        imageUrl: item.imageUrl,
                        unit: item.unit,
                        qty: item.qty,
                        unitPriceMinor: item.priceMinor,
                        discountPriceMinor: item.discountPriceMinor,
                        lineTotalMinor: item.lineTotalMinor,
                        cartItemAddedAt: cartItem.addedAt,
                    });

                    subtotalMinor += item.lineTotalMinor;
                    discountMinor += item.lineDiscountMinor;
                }

                const orderNumber =
                    `GB-${now.getUTCFullYear()}-${new ObjectId().toString().toUpperCase()}`;

                const isStripe = input.paymentMethod === "STRIPE";

                const order: Omit<OrderRecord, "_id"> = {
                    checkoutId,
                    orderNumber,
                    idempotencyKey,
                    customerId,
                    storeId,
                    storeName: storeItems[0]?.storeName ?? "",
                    items: orderItems,
                    delivery,
                    subtotalMinor,
                    discountMinor,
                    deliveryFeeMinor: DELIVERY_FEE_MINOR,
                    totalMinor: subtotalMinor + DELIVERY_FEE_MINOR,
                    currency: "BDT",
                    paymentMethod: input.paymentMethod,
                    paymentStatus: "UNPAID",
                    orderStatus: "PENDING",
                    stockState: isStripe ? "RESERVED" : "DEDUCTED",
                    reservationExpiresAt: null,
                    stripeSessionId: null,
                    stripeCreationState: isStripe ? "CREATING" : null,
                    createdAt: now,
                    updatedAt: now,
                };

                const result = await orderCollection.insertOne(
                    order,
                    { session },
                );

                await paymentCollection.insertOne(
                    {
                        orderId: result.insertedId,
                        checkoutId,
                        orderNumber,
                        customerId,
                        storeId,
                        provider: input.paymentMethod,
                        type: "CHARGE",
                        status: "PENDING",
                        amountMinor: order.totalMinor,
                        currency: "BDT",
                        transactionId: null,
                        recordedAt: now,
                        updatedAt: now,
                    },
                    { session },
                );

                createdOrders.push({
                    _id: result.insertedId,
                    ...order,
                });
            }

            if (input.paymentMethod === "COD") {
                const purchasedItems = createdOrders.flatMap(
                    (order) => order.items,
                );

                const remainingItems = cart.items
                    .map((cartItem) => {
                        const purchasedItem = purchasedItems.find(
                            (item) =>
                                item.productId.equals(cartItem.productId) &&
                                item.cartItemAddedAt.getTime() ===
                                    cartItem.addedAt.getTime(),
                        );

                        return {
                            ...cartItem,
                            qty: Math.max(
                                0,
                                cartItem.qty - (purchasedItem?.qty ?? 0),
                            ),
                        };
                    })
                    .filter((item) => item.qty > 0);

                await cartCollection.updateOne(
                    { customerId },
                    {
                        $set: {
                            items: remainingItems,
                            updatedAt: now,
                        },
                        $unset: { storeId: "" },
                    },
                    { session },
                );
            }

            return { orders: createdOrders, reused: false };
        });
    } finally {
        await session.endSession();
    }

    const firstOrder = txResult.orders[0];
    if (!firstOrder) {
        throw new OrderServiceError(500, "Unable to create order.");
    }

    if (firstOrder.paymentMethod !== "STRIPE") {
        return buildCheckoutResponse(txResult.orders, txResult.reused);
    }

    const checkoutId = firstOrder.checkoutId;
    const existingSessionOrder = txResult.orders.find((order) =>
        Boolean(order.stripeSessionId),
    );
    const existingSessionId = existingSessionOrder?.stripeSessionId ?? null;

    if (existingSessionId) {
        const missingSessionOrders = txResult.orders.some(
            (order) => order.stripeSessionId !== existingSessionId,
        );

        if (missingSessionOrders) {
            await orderCollection.updateMany(
                {
                    checkoutId,
                    paymentMethod: "STRIPE",
                    stockState: "RESERVED",
                    stripeSessionId: null,
                },
                {
                    $set: {
                        stripeSessionId: existingSessionId,
                        reservationExpiresAt:
                            existingSessionOrder?.reservationExpiresAt ?? null,
                        stripeCreationState: "CREATED",
                        updatedAt: new Date(),
                    },
                },
            );
        }

        const verifiedOrders = await orderCollection
            .find({ checkoutId })
            .sort({ _id: 1 })
            .toArray();
        const allMatch =
            verifiedOrders.length > 0 &&
            verifiedOrders.every(
                (order) => order.stripeSessionId === existingSessionId,
            );

        if (!allMatch) {
            throw new OrderServiceError(
                503,
                "Checkout session state is still syncing. Please retry.",
                "STRIPE_UNAVAILABLE",
            );
        }

        if (
            verifiedOrders.every(
                (order) =>
                    order.paymentStatus === "PAID" &&
                    order.stockState === "FINALIZED",
            )
        ) {
            return buildCheckoutResponse(verifiedOrders, txResult.reused);
        }

        let retrieved;
        try {
            retrieved = await retrieveExistingCheckoutSession(
                existingSessionId,
                verifiedOrders,
            );
        } catch {
            throw new OrderServiceError(
                503,
                "Unable to verify Stripe checkout session. Please retry.",
                "STRIPE_UNAVAILABLE",
            );
        }

        if (retrieved.status === "open") {
            const latestOrders = await orderCollection
                .find({ checkoutId })
                .sort({ _id: 1 })
                .toArray();
            if (isPayableStripeGroup(latestOrders, existingSessionId)) {
                return buildCheckoutResponse(
                    latestOrders,
                    txResult.reused,
                    retrieved.checkoutUrl,
                );
            }
            return buildCheckoutResponse(latestOrders, txResult.reused);
        }

        if (
            retrieved.status === "complete" &&
            retrieved.evidence.paymentStatus === "paid"
        ) {
            const fulfilled = await fulfillStripeCheckoutGroup(checkoutId, {
                evidence: retrieved.evidence,
            });
            return buildCheckoutResponse(fulfilled.orders, txResult.reused);
        }

        if (retrieved.status === "complete") {
            return buildCheckoutResponse(verifiedOrders, txResult.reused);
        }

        throw new OrderServiceError(
            409,
            "Your Stripe checkout session has expired. Please reconcile or cancel and place a new order.",
            "STRIPE_SESSION_EXPIRED",
            undefined,
            undefined,
            {
                checkoutId,
                orderId: firstOrder._id.toString(),
            },
        );
    }

    if (
        firstOrder.stockState !== "RESERVED" ||
        firstOrder.paymentStatus !== "UNPAID"
    ) {
        return buildCheckoutResponse(txResult.orders, txResult.reused);
    }

    if (!isWithinSafeStripeCreationWindow(firstOrder.createdAt)) {
        await orderCollection.updateMany(
            {
                checkoutId,
                paymentMethod: "STRIPE",
                stockState: "RESERVED",
                stripeSessionId: null,
            },
            {
                $set: {
                    stripeCreationState: "RECOVERY_REQUIRED",
                    updatedAt: new Date(),
                },
            },
        );
        throw new OrderServiceError(
            503,
            "Checkout session requires recovery. Please reconcile your order.",
            "STRIPE_RECOVERY_REQUIRED",
            undefined,
            undefined,
            {
                checkoutId,
                orderId: firstOrder._id.toString(),
            },
        );
    }

    try {
        const stripeSession = await createCombinedCheckoutSession(
            txResult.orders,
            `checkout-${checkoutId}`,
        );

        const updatedAt = new Date();
        await orderCollection.updateMany(
            {
                checkoutId,
                paymentMethod: "STRIPE",
                stockState: "RESERVED",
                stripeSessionId: null,
            },
            {
                $set: {
                    stripeSessionId: stripeSession.stripeSessionId,
                    reservationExpiresAt: stripeSession.reservationExpiresAt,
                    stripeCreationState: "CREATED",
                    updatedAt,
                },
            },
        );

        const persistedOrders = await orderCollection
            .find({ checkoutId })
            .sort({ _id: 1 })
            .toArray();
        const allPersisted =
            persistedOrders.length > 0 &&
            persistedOrders.every(
                (order) =>
                    order.stripeSessionId === stripeSession.stripeSessionId,
            );

        if (!allPersisted) {
            throw new OrderServiceError(
                503,
                "Checkout session state is still syncing. Please retry.",
                "STRIPE_UNAVAILABLE",
            );
        }

        if (
            isPayableStripeGroup(
                persistedOrders,
                stripeSession.stripeSessionId,
            )
        ) {
            return buildCheckoutResponse(
                persistedOrders,
                txResult.reused,
                stripeSession.checkoutUrl,
            );
        }

        return buildCheckoutResponse(persistedOrders, txResult.reused);
    } catch (error) {
        if (error instanceof OrderServiceError) {
            throw error;
        }

        await orderCollection.updateMany(
            {
                checkoutId,
                paymentMethod: "STRIPE",
                stockState: "RESERVED",
                stripeSessionId: null,
            },
            {
                $set: {
                    stripeCreationState: "RECOVERY_REQUIRED",
                    updatedAt: new Date(),
                },
            },
        );

        throw new OrderServiceError(
            503,
            "Unable to reach Stripe right now. Please retry or reconcile checkout.",
            "STRIPE_RECOVERY_REQUIRED",
            undefined,
            undefined,
            {
                checkoutId,
                orderId: firstOrder._id.toString(),
            },
        );
    }
};

const getOrderPaymentStatus = async (
    customerIdValue: string,
    orderIdValue: string,
    checkoutIdQuery?: string,
) => {
    if (!ObjectId.isValid(customerIdValue)) {
        throw new OrderServiceError(401, "Invalid customer account.");
    }
    if (!ObjectId.isValid(orderIdValue)) {
        throw new OrderServiceError(400, "Invalid order ID.");
    }

    const customerId = new ObjectId(customerIdValue);
    const orderId = new ObjectId(orderIdValue);

    const order = await orderCollection.findOne({ _id: orderId, customerId });
    if (!order) {
        throw new OrderServiceError(404, "Order not found.");
    }

    if (
        checkoutIdQuery &&
        checkoutIdQuery.trim() &&
        order.checkoutId !== checkoutIdQuery.trim()
    ) {
        throw new OrderServiceError(404, "Order not found.");
    }

    const orders = await orderCollection
        .find({ checkoutId: order.checkoutId, customerId })
        .sort({ _id: 1 })
        .toArray();

    return buildPaymentStatusResponse(orders);
};

const getCheckoutPaymentStatus = async (
    customerIdValue: string,
    checkoutIdValue: string,
) => {
    if (!ObjectId.isValid(customerIdValue)) {
        throw new OrderServiceError(401, "Invalid customer account.");
    }
    const checkoutId = requiredText(checkoutIdValue, "checkout ID", 128);
    const customerId = new ObjectId(customerIdValue);

    const orders = await orderCollection
        .find({ checkoutId, customerId })
        .sort({ _id: 1 })
        .toArray();

    if (orders.length === 0) {
        throw new OrderServiceError(404, "Checkout orders not found.");
    }

    return buildPaymentStatusResponse(orders);
};

const reconcileOrderGroup = async (
    actor: { id: string; role: string },
    orderIdValue: string,
) => {
    if (!ObjectId.isValid(actor.id)) {
        throw new OrderServiceError(401, "Invalid account.");
    }
    if (!ObjectId.isValid(orderIdValue)) {
        throw new OrderServiceError(400, "Invalid order ID.");
    }

    const orderId = new ObjectId(orderIdValue);
    const targetOrder = await orderCollection.findOne({ _id: orderId });

    if (!targetOrder) {
        throw new OrderServiceError(404, "Order not found.");
    }

    if (
        actor.role !== "ADMIN" &&
        !targetOrder.customerId.equals(new ObjectId(actor.id))
    ) {
        throw new OrderServiceError(403, "Forbidden");
    }

    const checkoutId = targetOrder.checkoutId;
    const checkoutOrders = await orderCollection
        .find({ checkoutId })
        .sort({ _id: 1 })
        .toArray();

    const firstOrder = checkoutOrders[0];
    if (!firstOrder) {
        throw new OrderServiceError(404, "Checkout orders not found.");
    }

    if (
        firstOrder.paymentMethod !== "STRIPE" ||
        firstOrder.stockState === "RESTORED" ||
        firstOrder.orderStatus === "CANCELLED" ||
        checkoutOrders.every(
            (order) =>
                order.paymentStatus === "PAID" &&
                order.stockState === "FINALIZED",
        )
    ) {
        return buildPaymentStatusResponse(checkoutOrders);
    }

    const existingSessionOrder = checkoutOrders.find((order) =>
        Boolean(order.stripeSessionId),
    );
    let sessionId = existingSessionOrder?.stripeSessionId ?? null;

    if (!sessionId) {
        let foundSession;
        try {
            foundSession = await findCheckoutSessionByCheckoutId(
                checkoutId,
                firstOrder.createdAt,
            );
        } catch {
            throw new OrderServiceError(
                503,
                "Unable to reach Stripe to reconcile checkout.",
                "STRIPE_UNAVAILABLE",
            );
        }

        if (foundSession) {
            try {
                verifyStripeSessionForCheckout(foundSession, checkoutOrders);
            } catch {
                throw new OrderServiceError(
                    409,
                    "Discovered Stripe session failed verification.",
                    "STRIPE_SESSION_INVALID",
                );
            }

            sessionId = foundSession.id;
            const reservationExpiresAt = foundSession.expires_at
                ? new Date(foundSession.expires_at * 1000)
                : null;
            await orderCollection.updateMany(
                {
                    checkoutId,
                    paymentMethod: "STRIPE",
                    stockState: "RESERVED",
                    stripeSessionId: null,
                },
                {
                    $set: {
                        stripeSessionId: sessionId,
                        ...(reservationExpiresAt
                            ? { reservationExpiresAt }
                            : {}),
                        stripeCreationState: "CREATED",
                        updatedAt: new Date(),
                    },
                },
            );

            const persistedOrders = await orderCollection
                .find({ checkoutId })
                .sort({ _id: 1 })
                .toArray();
            if (
                persistedOrders.length === 0 ||
                !persistedOrders.every(
                    (order) => order.stripeSessionId === sessionId,
                )
            ) {
                throw new OrderServiceError(
                    503,
                    "Checkout session state is still syncing. Please retry.",
                    "STRIPE_UNAVAILABLE",
                );
            }
        } else if (isWithinSafeStripeCreationWindow(firstOrder.createdAt)) {
            try {
                const created = await createCombinedCheckoutSession(
                    checkoutOrders,
                    `checkout-${checkoutId}`,
                );
                await orderCollection.updateMany(
                    {
                        checkoutId,
                        paymentMethod: "STRIPE",
                        stockState: "RESERVED",
                        stripeSessionId: null,
                    },
                    {
                        $set: {
                            stripeSessionId: created.stripeSessionId,
                            reservationExpiresAt: created.reservationExpiresAt,
                            stripeCreationState: "CREATED",
                            updatedAt: new Date(),
                        },
                    },
                );
                const refreshed = await orderCollection
                    .find({ checkoutId })
                    .sort({ _id: 1 })
                    .toArray();
                if (
                    refreshed.length === 0 ||
                    !refreshed.every(
                        (order) =>
                            order.stripeSessionId === created.stripeSessionId,
                    )
                ) {
                    throw new OrderServiceError(
                        503,
                        "Checkout session state is still syncing. Please retry.",
                        "STRIPE_UNAVAILABLE",
                    );
                }

                const statusResponse = await buildPaymentStatusResponse(refreshed);
                if (isPayableStripeGroup(refreshed, created.stripeSessionId)) {
                    return {
                        ...statusResponse,
                        checkoutUrl: created.checkoutUrl,
                    };
                }
                return statusResponse;
            } catch (error) {
                if (error instanceof OrderServiceError) {
                    throw error;
                }
                await orderCollection.updateMany(
                    {
                        checkoutId,
                        paymentMethod: "STRIPE",
                        stockState: "RESERVED",
                        stripeSessionId: null,
                    },
                    {
                        $set: {
                            stripeCreationState: "RECOVERY_REQUIRED",
                            updatedAt: new Date(),
                        },
                    },
                );
                const refreshed = await orderCollection
                    .find({ checkoutId })
                    .sort({ _id: 1 })
                    .toArray();
                return {
                    ...(await buildPaymentStatusResponse(refreshed)),
                    recoveryRequired: true,
                };
            }
        } else if (
            hasDeterministicExpiryPassed(firstOrder.createdAt) &&
            isWithinIdempotencyProbeWindow(firstOrder.createdAt)
        ) {
            let probeResult;
            try {
                probeResult = await probeCheckoutSessionCreation(
                    checkoutOrders,
                    `checkout-${checkoutId}`,
                );
            } catch {
                await orderCollection.updateMany(
                    {
                        checkoutId,
                        paymentMethod: "STRIPE",
                        stockState: "RESERVED",
                        stripeSessionId: null,
                    },
                    {
                        $set: {
                            stripeCreationState: "RECOVERY_REQUIRED",
                            updatedAt: new Date(),
                        },
                    },
                );
                const refreshed = await orderCollection
                    .find({ checkoutId })
                    .sort({ _id: 1 })
                    .toArray();
                return {
                    ...(await buildPaymentStatusResponse(refreshed)),
                    recoveryRequired: true,
                };
            }

            if (probeResult.kind === "session") {
                sessionId = probeResult.session.id;
                const reservationExpiresAt = probeResult.session.expires_at
                    ? new Date(probeResult.session.expires_at * 1000)
                    : null;
                await orderCollection.updateMany(
                    {
                        checkoutId,
                        paymentMethod: "STRIPE",
                        stockState: "RESERVED",
                        stripeSessionId: null,
                    },
                    {
                        $set: {
                            stripeSessionId: sessionId,
                            ...(reservationExpiresAt
                                ? { reservationExpiresAt }
                                : {}),
                            stripeCreationState: "CREATED",
                            updatedAt: new Date(),
                        },
                    },
                );
            } else {
                await releaseStripeReservations(checkoutId, null);
                const refreshed = await orderCollection
                    .find({ checkoutId })
                    .sort({ _id: 1 })
                    .toArray();
                return buildPaymentStatusResponse(refreshed);
            }
        } else {
            await orderCollection.updateMany(
                {
                    checkoutId,
                    paymentMethod: "STRIPE",
                    stockState: "RESERVED",
                    stripeSessionId: null,
                },
                {
                    $set: {
                        stripeCreationState: "RECOVERY_REQUIRED",
                        updatedAt: new Date(),
                    },
                },
            );
            const refreshed = await orderCollection
                .find({ checkoutId })
                .sort({ _id: 1 })
                .toArray();
            return {
                ...(await buildPaymentStatusResponse(refreshed)),
                recoveryRequired: true,
            };
        }
    }

    const ordersToVerify = await orderCollection
        .find({ checkoutId })
        .sort({ _id: 1 })
        .toArray();

    let retrieved;
    try {
        retrieved = await retrieveExistingCheckoutSession(
            sessionId,
            ordersToVerify,
        );
    } catch {
        throw new OrderServiceError(
            503,
            "Unable to verify Stripe checkout session.",
            "STRIPE_UNAVAILABLE",
        );
    }

    if (retrieved.status === "open") {
        const latestOrders = await orderCollection
            .find({ checkoutId })
            .sort({ _id: 1 })
            .toArray();
        const statusResponse = await buildPaymentStatusResponse(latestOrders);
        if (isPayableStripeGroup(latestOrders, sessionId)) {
            return {
                ...statusResponse,
                checkoutUrl: retrieved.checkoutUrl,
            };
        }
        return statusResponse;
    }

    if (
        retrieved.status === "complete" &&
        retrieved.evidence.paymentStatus === "paid"
    ) {
        const fulfilled = await fulfillStripeCheckoutGroup(checkoutId, {
            evidence: retrieved.evidence,
        });
        return buildPaymentStatusResponse(fulfilled.orders);
    }

    if (
        retrieved.status === "expired" &&
        retrieved.evidence.paymentStatus !== "paid"
    ) {
        await releaseStripeReservations(checkoutId, retrieved.evidence);
        const refreshed = await orderCollection
            .find({ checkoutId })
            .sort({ _id: 1 })
            .toArray();
        return buildPaymentStatusResponse(refreshed);
    }

    return buildPaymentStatusResponse(ordersToVerify);
};

export default {
    createOrder,
    getOrderPaymentStatus,
    getCheckoutPaymentStatus,
    reconcileOrderGroup,
    fulfillStripeCheckoutGroup,
    releaseStripeReservations,
};