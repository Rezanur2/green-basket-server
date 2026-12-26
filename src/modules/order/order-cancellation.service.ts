import { ObjectId, type Filter } from "mongodb";
import { client } from "../../config/db.ts";
import { paymentCollection } from "../payment/payment.model.ts";
import { productCollection } from "../product/product.model.ts";
import { orderCollection, type OrderRecord } from "./order.model.ts";
import orderQueryService, {
    type OrderDetailActor,
    type ScopedOrderDetail,
} from "./order-query.service.ts";
import { OrderServiceError } from "./order.service.ts";

function isAlreadyCancelledUnpaidCod(order: OrderRecord) {
    return (
        order.paymentMethod === "COD" &&
        order.orderStatus === "CANCELLED" &&
        order.paymentStatus === "CANCELLED" &&
        order.stockState === "RESTORED"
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

async function cancelCustomerOrder(
    customerIdValue: string,
    orderIdValue: string,
): Promise<ScopedOrderDetail> {
    if (!ObjectId.isValid(customerIdValue)) {
        throw new OrderServiceError(401, "Invalid customer account.");
    }

    return cancelUnpaidCodOrder(
        { id: customerIdValue, role: "CUSTOMER" },
        { customerId: new ObjectId(customerIdValue) },
        orderIdValue,
    );
}

async function cancelManagerOrder(
    actor: OrderDetailActor,
    assignedStoreId: ObjectId,
    orderIdValue: string,
): Promise<ScopedOrderDetail> {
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
