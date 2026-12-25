import { ObjectId } from "mongodb";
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
    createCombinedCheckoutSession,
    isDefinitiveStripeCreationError,
    isWithinSafeStripeCreationWindow,
    retrieveExistingCheckoutSession,
} from "./stripe-checkout.service.ts";

const DELIVERY_FEE_MINOR = 6000;

interface CheckoutSummary {
    subtotalMinor: number;
    discountMinor: number;
    deliveryFeeMinor: number;
    totalMinor: number;
}

export class OrderServiceError extends Error {
    statusCode: number;
    code?: string;
    warnings?: CartWarning[];
    summary?: CheckoutSummary;

    constructor(
        statusCode: number,
        message: string,
        code?: string,
        warnings?: CartWarning[],
        summary?: CheckoutSummary,
    ) {
        super(message);
        this.statusCode = statusCode;
        this.code = code;
        this.warnings = warnings;
        this.summary = summary;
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
        },
    };
}

async function releaseStripeReservations(checkoutId: string) {
    const session = client.startSession();
    try {
        await session.withTransaction(async () => {
            const now = new Date();
            const ordersToRelease = await orderCollection
                .find(
                    {
                        checkoutId,
                        paymentMethod: "STRIPE",
                        paymentStatus: "UNPAID",
                        stockState: "RESERVED",
                        stripeSessionId: null,
                    },
                    { session },
                )
                .toArray();

            if (ordersToRelease.length === 0) {
                return;
            }

            const releaseResult = await orderCollection.updateMany(
                {
                    checkoutId,
                    paymentMethod: "STRIPE",
                    paymentStatus: "UNPAID",
                    stockState: "RESERVED",
                    stripeSessionId: null,
                },
                {
                    $set: {
                        stockState: "RESTORED",
                        orderStatus: "CANCELLED",
                        paymentStatus: "FAILED",
                        updatedAt: now,
                    },
                },
                { session },
            );

            if (releaseResult.modifiedCount === 0) {
                return;
            }

            for (const order of ordersToRelease) {
                for (const item of order.items) {
                    await productCollection.updateOne(
                        { _id: item.productId, storeId: order.storeId },
                        {
                            $inc: { stock: item.qty },
                            $set: { updatedAt: now },
                        },
                        { session },
                    );
                }
            }

            await paymentCollection.updateMany(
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
        });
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
                        updatedAt: new Date(),
                    },
                },
            );
        }

        const verifiedOrders = await orderCollection
            .find({ checkoutId })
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
            return buildCheckoutResponse(
                verifiedOrders,
                txResult.reused,
                retrieved.checkoutUrl,
            );
        }

        if (retrieved.status === "complete") {
            return buildCheckoutResponse(verifiedOrders, txResult.reused);
        }

        throw new OrderServiceError(
            409,
            "Your Stripe checkout session has expired. Please cancel and place a new order.",
            "STRIPE_SESSION_EXPIRED",
        );
    }

    if (
        firstOrder.stockState !== "RESERVED" ||
        firstOrder.paymentStatus !== "UNPAID"
    ) {
        return buildCheckoutResponse(txResult.orders, txResult.reused);
    }

    if (!isWithinSafeStripeCreationWindow(firstOrder.createdAt)) {
        throw new OrderServiceError(
            409,
            "Checkout reservation window expired. Please cancel and try again.",
            "CHECKOUT_EXPIRED",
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
                    updatedAt,
                },
            },
        );

        const persistedOrders = await orderCollection
            .find({ checkoutId })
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

        return buildCheckoutResponse(
            persistedOrders,
            txResult.reused,
            stripeSession.checkoutUrl,
        );
    } catch (error) {
        if (error instanceof OrderServiceError) {
            throw error;
        }

        if (!txResult.reused && isDefinitiveStripeCreationError(error)) {
            const latestOrders = await orderCollection
                .find({ checkoutId })
                .toArray();
            const safeToRelease =
                latestOrders.length > 0 &&
                latestOrders.every(
                    (order) =>
                        order.stripeSessionId === null &&
                        order.stockState === "RESERVED" &&
                        order.paymentStatus === "UNPAID",
                );

            if (safeToRelease) {
                await releaseStripeReservations(checkoutId);
                throw new OrderServiceError(
                    502,
                    "Unable to start Stripe checkout. Please try again.",
                    "STRIPE_SESSION_FAILED",
                );
            }
        }

        throw new OrderServiceError(
            503,
            "Unable to reach Stripe right now. Please retry checkout.",
            "STRIPE_UNAVAILABLE",
        );
    }
};

export default {
    createOrder,
};