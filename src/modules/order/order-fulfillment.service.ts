import { ObjectId } from "mongodb";
import { client } from "../../config/db.ts";
import { paymentCollection } from "../payment/payment.model.ts";
import {
    orderCollection,
    type OrderRecord,
    type OrderStatus,
} from "./order.model.ts";
import orderCancellationService from "./order-cancellation.service.ts";
import orderQueryService, {
    VALID_ORDER_STATUSES,
    type OrderDetailActor,
    type ScopedOrderDetail,
} from "./order-query.service.ts";
import { OrderServiceError } from "./order.service.ts";

const NEXT_ALLOWED_STATUS: Partial<Record<OrderStatus, OrderStatus>> = {
    PENDING: "CONFIRMED",
    CONFIRMED: "PROCESSING",
    PROCESSING: "READY_FOR_DELIVERY",
    READY_FOR_DELIVERY: "OUT_FOR_DELIVERY",
    OUT_FOR_DELIVERY: "DELIVERED",
};

export interface UpdateManagerOrderStatusInput {
    nextStatus: string;
    codCollected?: boolean;
}

async function updateManagerOrderStatus(
    actor: OrderDetailActor,
    assignedStoreId: ObjectId,
    orderIdValue: string,
    input: UpdateManagerOrderStatusInput,
): Promise<ScopedOrderDetail> {
    if (!ObjectId.isValid(orderIdValue)) {
        throw new OrderServiceError(400, "Invalid order ID.");
    }

    const normalizedNext = input.nextStatus.trim().toUpperCase();
    if (!VALID_ORDER_STATUSES.includes(normalizedNext as OrderStatus)) {
        throw new OrderServiceError(400, "Invalid nextStatus value.");
    }
    const nextStatus = normalizedNext as OrderStatus;

    if (nextStatus === "CANCELLED") {
        if (input.codCollected === true) {
            throw new OrderServiceError(
                400,
                "codCollected is only valid when delivering an unpaid COD order.",
            );
        }
        return orderCancellationService.cancelManagerOrder(
            actor,
            assignedStoreId,
            orderIdValue,
        );
    }

    const orderId = new ObjectId(orderIdValue);
    const existingOrder = (await orderCollection.findOne({
        _id: orderId,
        storeId: assignedStoreId,
    })) as OrderRecord | null;

    if (!existingOrder) {
        throw new OrderServiceError(404, "Order not found.");
    }

    if (
        existingOrder.paymentMethod === "STRIPE" &&
        existingOrder.paymentStatus !== "PAID"
    ) {
        throw new OrderServiceError(
            409,
            "Unpaid Stripe orders cannot be processed.",
        );
    }

    if (
        existingOrder.orderStatus === "DELIVERED" ||
        existingOrder.orderStatus === "CANCELLED"
    ) {
        throw new OrderServiceError(
            409,
            `Order is already in terminal status ${existingOrder.orderStatus}.`,
        );
    }

    const expectedNext = NEXT_ALLOWED_STATUS[existingOrder.orderStatus];
    if (expectedNext !== nextStatus) {
        throw new OrderServiceError(
            409,
            `Invalid status transition from ${existingOrder.orderStatus} to ${nextStatus}.`,
        );
    }

    const requiresCodCollection =
        existingOrder.paymentMethod === "COD" &&
        existingOrder.paymentStatus === "UNPAID" &&
        nextStatus === "DELIVERED";

    if (input.codCollected === true && !requiresCodCollection) {
        throw new OrderServiceError(
            400,
            "codCollected is only valid when delivering an unpaid COD order.",
        );
    }

    if (requiresCodCollection && input.codCollected !== true) {
        throw new OrderServiceError(
            400,
            "Confirm COD payment collection before marking as delivered.",
        );
    }

    const now = new Date();

    if (requiresCodCollection) {
        const session = client.startSession();
        try {
            await session.withTransaction(async () => {
                const orderUpdate = await orderCollection.updateOne(
                    {
                        _id: orderId,
                        storeId: assignedStoreId,
                        orderStatus: "OUT_FOR_DELIVERY",
                        paymentMethod: "COD",
                        paymentStatus: "UNPAID",
                    },
                    {
                        $set: {
                            orderStatus: "DELIVERED",
                            paymentStatus: "PAID",
                            updatedAt: now,
                        },
                    },
                    { session },
                );

                if (orderUpdate.modifiedCount !== 1) {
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
                    !chargePayment.customerId.equals(
                        existingOrder.customerId,
                    ) ||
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
                            status: "PAID",
                            transactionId: `cod-${existingOrder.orderNumber}`,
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
            });
        } finally {
            await session.endSession();
        }
    } else {
        const orderUpdate = await orderCollection.updateOne(
            {
                _id: orderId,
                storeId: assignedStoreId,
                orderStatus: existingOrder.orderStatus,
                paymentStatus: existingOrder.paymentStatus,
            },
            {
                $set: {
                    orderStatus: nextStatus,
                    updatedAt: now,
                },
            },
        );

        if (orderUpdate.modifiedCount !== 1) {
            throw new OrderServiceError(
                409,
                "Order was updated concurrently. Please refresh and retry.",
            );
        }
    }

    return orderQueryService.getScopedOrderDetail(actor, orderId.toString());
}

export default {
    updateManagerOrderStatus,
};
