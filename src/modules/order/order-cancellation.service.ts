import { ObjectId, type Filter } from "mongodb";
import { client } from "../../config/db.ts";
import { paymentCollection } from "../payment/payment.model.ts";
import { productCollection } from "../product/product.model.ts";
import { orderCollection, type OrderRecord } from "./order.model.ts";
import {
    expireCheckoutSession,
    retrieveExistingCheckoutSession,
} from "../stripe/stripe-checkout.service.ts";
import { reconcileOrExecuteOrderRefund } from "../stripe/stripe-refund.service.ts";
import orderQueryService, {
    type OrderDetailActor,
    type ScopedOrderDetail,
} from "./order-query.service.ts";
import orderService, { OrderServiceError } from "./order.service.ts";

function isAlreadyCancelledUnpaidCod(order: OrderRecord) {
    return (
        order.paymentMethod === "COD" &&
        order.orderStatus === "CANCELLED" &&
        order.paymentStatus === "CANCELLED" &&
        order.stockState === "RESTORED"
    );
}

function isAlreadyCancelledStripeGroup(orders: OrderRecord[]) {
    return (
        orders.length > 0 &&
        orders.every(
            (order) =>
                order.paymentMethod === "STRIPE" &&
                order.orderStatus === "CANCELLED" &&
                order.stockState === "RESTORED" &&
                (order.paymentStatus === "CANCELLED" ||
                    order.paymentStatus === "FAILED"),
        )
    );
}

async function cancelUnpaidStripeCheckoutGroup(
    actor: OrderDetailActor,
    selectedOrder: OrderRecord,
): Promise<ScopedOrderDetail> {
    const customerId = selectedOrder.customerId;
    const checkoutId = selectedOrder.checkoutId;

    let checkoutOrders = (await orderCollection
        .find({ checkoutId, customerId })
        .sort({ _id: 1 })
        .toArray()) as OrderRecord[];

    if (checkoutOrders.length === 0) {
        throw new OrderServiceError(404, "Order not found.");
    }

    if (isAlreadyCancelledStripeGroup(checkoutOrders)) {
        return orderQueryService.getScopedOrderDetail(
            actor,
            selectedOrder._id.toString(),
        );
    }

    if (
        checkoutOrders.some(
            (order) =>
                order.paymentStatus === "PAID" ||
                order.stockState === "FINALIZED",
        )
    ) {
        throw new OrderServiceError(
            409,
            "Payment has already been completed. Please submit a fresh cancellation request.",
        );
    }

    if (
        !checkoutOrders.every(
            (order) =>
                order.paymentMethod === "STRIPE" &&
                order.paymentStatus === "UNPAID" &&
                order.stockState === "RESERVED",
        )
    ) {
        throw new OrderServiceError(
            409,
            "Checkout group is not eligible for unpaid Stripe cancellation.",
        );
    }

    let sessionId =
        checkoutOrders.find((order) => Boolean(order.stripeSessionId))
            ?.stripeSessionId ?? null;

    if (!sessionId) {
        const reconciled = await orderService.reconcileOrderGroup(
            { id: actor.id, role: "CUSTOMER" },
            selectedOrder._id.toString(),
        );

        checkoutOrders = (await orderCollection
            .find({ checkoutId, customerId })
            .sort({ _id: 1 })
            .toArray()) as OrderRecord[];

        if (isAlreadyCancelledStripeGroup(checkoutOrders)) {
            return orderQueryService.getScopedOrderDetail(
                actor,
                selectedOrder._id.toString(),
            );
        }

        if (
            checkoutOrders.some(
                (order) =>
                    order.paymentStatus === "PAID" ||
                    order.stockState === "FINALIZED",
            )
        ) {
            throw new OrderServiceError(
                409,
                "Payment has already been completed. Please submit a fresh cancellation request.",
            );
        }

        sessionId =
            checkoutOrders.find((order) => Boolean(order.stripeSessionId))
                ?.stripeSessionId ?? null;

        if (!sessionId || ("recoveryRequired" in reconciled && reconciled.recoveryRequired)) {
            throw new OrderServiceError(
                503,
                "Unable to confirm Stripe session state. Reservations preserved; please retry.",
                "STRIPE_UNAVAILABLE",
            );
        }
    }

    let retrieved;
    try {
        retrieved = await retrieveExistingCheckoutSession(
            sessionId,
            checkoutOrders,
        );
    } catch {
        throw new OrderServiceError(
            503,
            "Unable to verify Stripe checkout session. Reservations preserved.",
            "STRIPE_UNAVAILABLE",
        );
    }

    if (
        retrieved.status === "complete" &&
        retrieved.evidence.paymentStatus === "paid"
    ) {
        await orderService.fulfillStripeCheckoutGroup(checkoutId, {
            evidence: retrieved.evidence,
        });
        throw new OrderServiceError(
            409,
            "Payment has already been completed. Please submit a fresh cancellation request.",
        );
    }

    let initiatedExpiry = false;

    if (retrieved.status === "open") {
        try {
            await expireCheckoutSession(sessionId, checkoutOrders);
            initiatedExpiry = true;
        } catch {
            let rechecked;
            try {
                rechecked = await retrieveExistingCheckoutSession(
                    sessionId,
                    checkoutOrders,
                );
            } catch {
                throw new OrderServiceError(
                    503,
                    "Unable to expire or verify Stripe checkout session. Reservations preserved.",
                    "STRIPE_UNAVAILABLE",
                );
            }

            if (
                rechecked.status === "complete" &&
                rechecked.evidence.paymentStatus === "paid"
            ) {
                await orderService.fulfillStripeCheckoutGroup(checkoutId, {
                    evidence: rechecked.evidence,
                });
                throw new OrderServiceError(
                    409,
                    "Payment has already been completed. Please submit a fresh cancellation request.",
                );
            }

            if (
                rechecked.status !== "expired" ||
                rechecked.evidence.paymentStatus !== "unpaid"
            ) {
                throw new OrderServiceError(
                    503,
                    "Stripe session could not be confirmed as non-payable. Reservations preserved.",
                    "STRIPE_UNAVAILABLE",
                );
            }
        }
    } else if (
        retrieved.status !== "expired" ||
        retrieved.evidence.paymentStatus !== "unpaid"
    ) {
        throw new OrderServiceError(
            503,
            "Stripe session could not be confirmed as non-payable. Reservations preserved.",
            "STRIPE_UNAVAILABLE",
        );
    }

    const now = new Date();
    const session = client.startSession();

    try {
        await session.withTransaction(async () => {
            const latestOrders = (await orderCollection
                .find({ checkoutId, customerId }, { session })
                .sort({ _id: 1 })
                .toArray()) as OrderRecord[];

            if (isAlreadyCancelledStripeGroup(latestOrders)) {
                if (
                    initiatedExpiry &&
                    latestOrders.every((order) => order.paymentStatus === "FAILED")
                ) {
                    const orderUpdate = await orderCollection.updateMany(
                        {
                            checkoutId,
                            customerId,
                            paymentMethod: "STRIPE",
                            orderStatus: "CANCELLED",
                            paymentStatus: "FAILED",
                            stockState: "RESTORED",
                        },
                        {
                            $set: {
                                paymentStatus: "CANCELLED",
                                updatedAt: now,
                            },
                        },
                        { session },
                    );
                    if (orderUpdate.modifiedCount !== latestOrders.length) {
                        throw new OrderServiceError(
                            409,
                            "Checkout group was updated concurrently. Please refresh and retry.",
                        );
                    }

                    const paymentUpdate = await paymentCollection.updateMany(
                        {
                            checkoutId,
                            customerId,
                            provider: "STRIPE",
                            type: "CHARGE",
                            status: "FAILED",
                        },
                        {
                            $set: {
                                status: "CANCELLED",
                                updatedAt: now,
                            },
                        },
                        { session },
                    );
                    if (paymentUpdate.modifiedCount !== latestOrders.length) {
                        throw new OrderServiceError(
                            409,
                            "Stripe payment allocations were updated concurrently.",
                        );
                    }
                }
                return;
            }

            if (
                latestOrders.some(
                    (order) =>
                        order.paymentStatus === "PAID" ||
                        order.stockState === "FINALIZED",
                )
            ) {
                throw new OrderServiceError(
                    409,
                    "Payment has already been completed. Please submit a fresh cancellation request.",
                );
            }

            if (
                latestOrders.length === 0 ||
                !latestOrders.every(
                    (order) =>
                        order.paymentMethod === "STRIPE" &&
                        order.paymentStatus === "UNPAID" &&
                        order.stockState === "RESERVED",
                )
            ) {
                throw new OrderServiceError(
                    409,
                    "Checkout group was updated concurrently. Please refresh and retry.",
                );
            }

            const orderUpdate = await orderCollection.updateMany(
                {
                    checkoutId,
                    customerId,
                    paymentMethod: "STRIPE",
                    paymentStatus: "UNPAID",
                    stockState: "RESERVED",
                },
                {
                    $set: {
                        orderStatus: "CANCELLED",
                        paymentStatus: "CANCELLED",
                        stockState: "RESTORED",
                        stripeSessionId: sessionId,
                        stripeCreationState: "CREATED",
                        updatedAt: now,
                    },
                },
                { session },
            );

            if (orderUpdate.modifiedCount !== latestOrders.length) {
                throw new OrderServiceError(
                    409,
                    "Checkout group was updated concurrently. Please refresh and retry.",
                );
            }

            const chargePayments = await paymentCollection
                .find(
                    {
                        checkoutId,
                        customerId,
                        provider: "STRIPE",
                        type: "CHARGE",
                    },
                    { session },
                )
                .toArray();

            if (chargePayments.length !== latestOrders.length) {
                throw new OrderServiceError(
                    409,
                    "Stripe payment allocations are missing or inconsistent.",
                );
            }

            for (const order of latestOrders) {
                const matchingPayment = chargePayments.find((payment) =>
                    payment.orderId.equals(order._id),
                );
                if (
                    !matchingPayment ||
                    matchingPayment.status !== "PENDING" ||
                    matchingPayment.amountMinor !== order.totalMinor ||
                    matchingPayment.currency !== order.currency ||
                    !matchingPayment.storeId.equals(order.storeId)
                ) {
                    throw new OrderServiceError(
                        409,
                        "Stripe payment allocation is missing or inconsistent.",
                    );
                }
            }

            const paymentUpdate = await paymentCollection.updateMany(
                {
                    checkoutId,
                    customerId,
                    provider: "STRIPE",
                    type: "CHARGE",
                    status: "PENDING",
                },
                {
                    $set: {
                        status: "CANCELLED",
                        updatedAt: now,
                    },
                },
                { session },
            );

            if (paymentUpdate.modifiedCount !== latestOrders.length) {
                throw new OrderServiceError(
                    409,
                    "Stripe payment allocations were updated concurrently.",
                );
            }

            for (const order of latestOrders) {
                for (const item of order.items) {
                    if (!Number.isInteger(item.qty) || item.qty < 1) {
                        throw new OrderServiceError(
                            409,
                            "Order item quantity is invalid for stock restoration.",
                        );
                    }

                    const productUpdate = await productCollection.updateOne(
                        {
                            _id: item.productId,
                            storeId: order.storeId,
                        },
                        {
                            $inc: { stock: item.qty },
                            $set: { updatedAt: now },
                        },
                        { session },
                    );

                    if (productUpdate.modifiedCount !== 1) {
                        throw new OrderServiceError(
                            409,
                            "Product record is missing or inconsistent during stock restoration.",
                        );
                    }
                }
            }
        });
    } finally {
        await session.endSession();
    }

    return orderQueryService.getScopedOrderDetail(
        actor,
        selectedOrder._id.toString(),
    );
}

async function cancelUnpaidCodOrder(
    actor: OrderDetailActor,
    scopeFilter: Filter<Omit<OrderRecord, "_id">>,
    orderIdValue: string,
): Promise<ScopedOrderDetail> {
    if (!ObjectId.isValid(actor.id)) {
        throw new OrderServiceError(401, "Invalid account.");
    }
    if (!ObjectId.isValid(orderIdValue)) {
        throw new OrderServiceError(400, "Invalid order ID.");
    }

    const orderId = new ObjectId(orderIdValue);
    const existingOrder = (await orderCollection.findOne({
        _id: orderId,
        ...scopeFilter,
    })) as OrderRecord | null;

    if (!existingOrder) {
        throw new OrderServiceError(404, "Order not found.");
    }

    if (existingOrder.paymentMethod !== "COD") {
        throw new OrderServiceError(
            409,
            "Stripe order cancellation is not available on this endpoint yet.",
        );
    }

    if (isAlreadyCancelledUnpaidCod(existingOrder)) {
        return orderQueryService.getScopedOrderDetail(actor, orderId.toString());
    }

    if (
        existingOrder.paymentStatus !== "UNPAID" ||
        existingOrder.stockState !== "DEDUCTED" ||
        (existingOrder.orderStatus !== "PENDING" &&
            existingOrder.orderStatus !== "CONFIRMED")
    ) {
        throw new OrderServiceError(
            409,
            `Order cannot be cancelled from status ${existingOrder.orderStatus}.`,
        );
    }

    const now = new Date();
    const session = client.startSession();

    try {
        await session.withTransaction(async () => {
            const orderUpdate = await orderCollection.updateOne(
                {
                    _id: orderId,
                    ...scopeFilter,
                    paymentMethod: "COD",
                    paymentStatus: "UNPAID",
                    stockState: "DEDUCTED",
                    orderStatus: { $in: ["PENDING", "CONFIRMED"] },
                },
                {
                    $set: {
                        orderStatus: "CANCELLED",
                        paymentStatus: "CANCELLED",
                        stockState: "RESTORED",
                        updatedAt: now,
                    },
                },
                { session },
            );

            if (orderUpdate.modifiedCount !== 1) {
                const latestOrder = (await orderCollection.findOne(
                    { _id: orderId, ...scopeFilter },
                    { session },
                )) as OrderRecord | null;

                if (latestOrder && isAlreadyCancelledUnpaidCod(latestOrder)) {
                    return;
                }

                throw new OrderServiceError(
                    409,
                    "Order was updated concurrently. Please refresh and retry.",
                );
            }

            const chargePayment = await paymentCollection.findOne(
                { orderId, type: "CHARGE" },
                { session },
            );

            if (
                !chargePayment ||
                chargePayment.provider !== "COD" ||
                chargePayment.status !== "PENDING" ||
                chargePayment.amountMinor !== existingOrder.totalMinor ||
                chargePayment.currency !== existingOrder.currency ||
                chargePayment.checkoutId !== existingOrder.checkoutId ||
                !chargePayment.customerId.equals(existingOrder.customerId) ||
                !chargePayment.storeId.equals(existingOrder.storeId)
            ) {
                throw new OrderServiceError(
                    409,
                    "COD payment allocation is missing or inconsistent.",
                );
            }

            const paymentUpdate = await paymentCollection.updateOne(
                {
                    _id: chargePayment._id,
                    orderId,
                    checkoutId: existingOrder.checkoutId,
                    customerId: existingOrder.customerId,
                    storeId: existingOrder.storeId,
                    type: "CHARGE",
                    provider: "COD",
                    status: "PENDING",
                    amountMinor: existingOrder.totalMinor,
                    currency: existingOrder.currency,
                },
                {
                    $set: {
                        status: "CANCELLED",
                        updatedAt: now,
                    },
                },
                { session },
            );

            if (paymentUpdate.modifiedCount !== 1) {
                throw new OrderServiceError(
                    409,
                    "COD payment record was updated concurrently.",
                );
            }

            for (const item of existingOrder.items) {
                if (!Number.isInteger(item.qty) || item.qty < 1) {
                    throw new OrderServiceError(
                        409,
                        "Order item quantity is invalid for stock restoration.",
                    );
                }

                const productUpdate = await productCollection.updateOne(
                    {
                        _id: item.productId,
                        storeId: existingOrder.storeId,
                    },
                    {
                        $inc: { stock: item.qty },
                        $set: { updatedAt: now },
                    },
                    { session },
                );

                if (productUpdate.modifiedCount !== 1) {
                    throw new OrderServiceError(
                        409,
                        "Product record is missing or inconsistent during stock restoration.",
                    );
                }
            }
        });
    } finally {
        await session.endSession();
    }

    return orderQueryService.getScopedOrderDetail(actor, orderId.toString());
}

function isAlreadyCancelledPaidStripe(order: OrderRecord) {
    return (
        order.paymentMethod === "STRIPE" &&
        order.orderStatus === "CANCELLED" &&
        order.stockState === "RESTORED" &&
        (order.paymentStatus === "REFUND_PENDING" ||
            order.paymentStatus === "REFUNDED" ||
            order.paymentStatus === "REFUND_FAILED")
    );
}

async function cancelPaidStripeOrder(
    actor: OrderDetailActor,
    scopeFilter: Filter<Omit<OrderRecord, "_id">>,
    orderIdValue: string,
): Promise<ScopedOrderDetail> {
    if (!ObjectId.isValid(actor.id)) {
        throw new OrderServiceError(401, "Invalid account.");
    }
    if (!ObjectId.isValid(orderIdValue)) {
        throw new OrderServiceError(400, "Invalid order ID.");
    }

    const orderId = new ObjectId(orderIdValue);
    const existingOrder = (await orderCollection.findOne({
        _id: orderId,
        ...scopeFilter,
    })) as OrderRecord | null;

    if (!existingOrder) {
        throw new OrderServiceError(404, "Order not found.");
    }

    if (isAlreadyCancelledPaidStripe(existingOrder)) {
        if (existingOrder.paymentStatus === "REFUND_PENDING") {
            await reconcileOrExecuteOrderRefund(orderId);
        }
        return orderQueryService.getScopedOrderDetail(actor, orderId.toString());
    }

    if (
        existingOrder.paymentMethod !== "STRIPE" ||
        existingOrder.paymentStatus !== "PAID" ||
        existingOrder.stockState !== "FINALIZED" ||
        (existingOrder.orderStatus !== "PENDING" &&
            existingOrder.orderStatus !== "CONFIRMED")
    ) {
        throw new OrderServiceError(
            409,
            `Order cannot be cancelled from status ${existingOrder.orderStatus}.`,
        );
    }

    const now = new Date();
    const session = client.startSession();
    let shouldExecuteRefund = true;

    try {
        await session.withTransaction(async () => {
            shouldExecuteRefund = true;
            const orderUpdate = await orderCollection.updateOne(
                {
                    _id: orderId,
                    ...scopeFilter,
                    paymentMethod: "STRIPE",
                    paymentStatus: "PAID",
                    stockState: "FINALIZED",
                    orderStatus: { $in: ["PENDING", "CONFIRMED"] },
                },
                {
                    $set: {
                        orderStatus: "CANCELLED",
                        paymentStatus: "REFUND_PENDING",
                        stockState: "RESTORED",
                        updatedAt: now,
                    },
                },
                { session },
            );

            if (orderUpdate.modifiedCount !== 1) {
                const latestOrder = (await orderCollection.findOne(
                    { _id: orderId, ...scopeFilter },
                    { session },
                )) as OrderRecord | null;

                if (latestOrder && isAlreadyCancelledPaidStripe(latestOrder)) {
                    shouldExecuteRefund =
                        latestOrder.paymentStatus === "REFUND_PENDING";
                    return;
                }

                throw new OrderServiceError(
                    409,
                    "Order was updated concurrently. Please refresh and retry.",
                );
            }

            const chargePayment = await paymentCollection.findOne(
                { orderId, type: "CHARGE" },
                { session },
            );

            if (
                !chargePayment ||
                chargePayment.provider !== "STRIPE" ||
                chargePayment.status !== "PAID" ||
                chargePayment.amountMinor !== existingOrder.totalMinor ||
                chargePayment.currency !== existingOrder.currency ||
                chargePayment.checkoutId !== existingOrder.checkoutId ||
                !chargePayment.customerId.equals(existingOrder.customerId) ||
                !chargePayment.storeId.equals(existingOrder.storeId) ||
                typeof chargePayment.transactionId !== "string" ||
                !chargePayment.transactionId.trim()
            ) {
                throw new OrderServiceError(
                    409,
                    "Paid Stripe charge allocation is missing or inconsistent.",
                );
            }

            for (const item of existingOrder.items) {
                if (!Number.isInteger(item.qty) || item.qty < 1) {
                    throw new OrderServiceError(
                        409,
                        "Order item quantity is invalid for stock restoration.",
                    );
                }

                const productUpdate = await productCollection.updateOne(
                    {
                        _id: item.productId,
                        storeId: existingOrder.storeId,
                    },
                    {
                        $inc: { stock: item.qty },
                        $set: { updatedAt: now },
                    },
                    { session },
                );

                if (productUpdate.modifiedCount !== 1) {
                    throw new OrderServiceError(
                        409,
                        "Product record is missing or inconsistent during stock restoration.",
                    );
                }
            }

            const existingRefund = await paymentCollection.findOne(
                { orderId, type: "REFUND" },
                { session },
            );

            if (existingRefund) {
                throw new OrderServiceError(
                    409,
                    "Refund record already exists for this order.",
                );
            }

            await paymentCollection.insertOne(
                {
                    orderId,
                    checkoutId: existingOrder.checkoutId,
                    orderNumber: existingOrder.orderNumber,
                    customerId: existingOrder.customerId,
                    storeId: existingOrder.storeId,
                    provider: "STRIPE",
                    type: "REFUND",
                    status: "REFUND_PENDING",
                    amountMinor: existingOrder.totalMinor,
                    currency: existingOrder.currency,
                    transactionId: null,
                    refundAttempt: 1,
                    refundAttemptStartedAt: now,
                    failureReason: "",
                    recordedAt: now,
                    updatedAt: now,
                },
                { session },
            );
        });
    } finally {
        await session.endSession();
    }

    if (shouldExecuteRefund) {
        await reconcileOrExecuteOrderRefund(orderId);
    }

    return orderQueryService.getScopedOrderDetail(actor, orderId.toString());
}

async function cancelCustomerOrder(
    customerIdValue: string,
    orderIdValue: string,
): Promise<ScopedOrderDetail> {
    if (!ObjectId.isValid(customerIdValue)) {
        throw new OrderServiceError(401, "Invalid customer account.");
    }
    if (!ObjectId.isValid(orderIdValue)) {
        throw new OrderServiceError(400, "Invalid order ID.");
    }

    const customerId = new ObjectId(customerIdValue);
    const existingOrder = (await orderCollection.findOne({
        _id: new ObjectId(orderIdValue),
        customerId,
    })) as OrderRecord | null;

    if (!existingOrder) {
        throw new OrderServiceError(404, "Order not found.");
    }

    if (existingOrder.paymentMethod === "STRIPE") {
        if (
            existingOrder.paymentStatus === "PAID" ||
            isAlreadyCancelledPaidStripe(existingOrder)
        ) {
            return cancelPaidStripeOrder(
                { id: customerIdValue, role: "CUSTOMER" },
                { customerId },
                orderIdValue,
            );
        }
        return cancelUnpaidStripeCheckoutGroup(
            { id: customerIdValue, role: "CUSTOMER" },
            existingOrder,
        );
    }

    return cancelUnpaidCodOrder(
        { id: customerIdValue, role: "CUSTOMER" },
        { customerId },
        orderIdValue,
    );
}

async function cancelManagerOrder(
    actor: OrderDetailActor,
    assignedStoreId: ObjectId,
    orderIdValue: string,
): Promise<ScopedOrderDetail> {
    if (!ObjectId.isValid(actor.id)) {
        throw new OrderServiceError(401, "Invalid account.");
    }
    if (!ObjectId.isValid(orderIdValue)) {
        throw new OrderServiceError(400, "Invalid order ID.");
    }

    const existingOrder = (await orderCollection.findOne({
        _id: new ObjectId(orderIdValue),
        storeId: assignedStoreId,
    })) as OrderRecord | null;

    if (!existingOrder) {
        throw new OrderServiceError(404, "Order not found.");
    }

    if (existingOrder.paymentMethod === "STRIPE") {
        if (
            existingOrder.paymentStatus === "PAID" ||
            isAlreadyCancelledPaidStripe(existingOrder)
        ) {
            return cancelPaidStripeOrder(
                actor,
                { storeId: assignedStoreId },
                orderIdValue,
            );
        }
        throw new OrderServiceError(
            409,
            "Managers cannot cancel unpaid Stripe checkout groups.",
        );
    }

    return cancelUnpaidCodOrder(
        actor,
        { storeId: assignedStoreId },
        orderIdValue,
    );
}

export default {
    cancelCustomerOrder,
    cancelManagerOrder,
};
