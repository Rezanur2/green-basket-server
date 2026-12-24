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

function buildCheckoutResponse(orders: OrderRecord[], reused: boolean) {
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
        },
    };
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

    if (input.paymentMethod !== "COD") {
        throw new OrderServiceError(400, "Only COD is currently available.");
    }

    if (
        !Number.isSafeInteger(input.expectedTotalMinor) ||
        input.expectedTotalMinor < 0
    ) {
        throw new OrderServiceError(400, "Invalid expected total.");
    }

    const session = client.startSession();

    try {
        return await session.withTransaction(async () => {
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
                return buildCheckoutResponse(existingOrders, true);
            }

            if (!cart || cart.items.length === 0) {
                throw new OrderServiceError(
                    400,
                    "Your cart is empty.",
                    "EMPTY_CART",
                );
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
                    paymentMethod: "COD",
                    paymentStatus: "UNPAID",
                    orderStatus: "PENDING",
                    stockState: "DEDUCTED",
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
                        provider: "COD",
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

            return buildCheckoutResponse(createdOrders, false);
        });
    } finally {
        await session.endSession();
    }
};

export default {
    createOrder,
};