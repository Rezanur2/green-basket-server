import { ObjectId, type Filter } from "mongodb";
import { db } from "../../config/db.ts";
import {
    paymentCollection,
    type Currency,
    type Payment,
    type PaymentProvider,
    type PaymentStatus,
} from "../payment/payment.model.ts";
import {
    orderCollection,
    type DeliveryAddress,
    type OrderItemSnapshot,
    type OrderPaymentStatus,
    type OrderRecord,
    type OrderStatus,
    type StockState,
} from "./order.model.ts";
import { userCollection } from "../user/user.model.ts";
import { OrderServiceError } from "./order.service.ts";

function escapeRegex(value: string) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export const VALID_ORDER_STATUSES: readonly OrderStatus[] = [
    "PENDING",
    "CONFIRMED",
    "PROCESSING",
    "READY_FOR_DELIVERY",
    "OUT_FOR_DELIVERY",
    "DELIVERED",
    "CANCELLED",
];

export interface OrderListQuery {
    page: number;
    limit: number;
    status?: OrderStatus;
    search?: string;
}

export interface OrderListMeta {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
}

export interface PublicOrderItemSnapshot {
    productId: string;
    name: string;
    imageUrl: string;
    unit: string;
    qty: number;
    unitPriceMinor: number;
    discountPriceMinor: number | null;
    lineTotalMinor: number;
}

export interface CustomerOrderListItem {
    id: string;
    checkoutId: string;
    orderNumber: string;
    storeId: string;
    storeName: string;
    items: PublicOrderItemSnapshot[];
    itemCount: number;
    subtotalMinor: number;
    discountMinor: number;
    deliveryFeeMinor: number;
    totalMinor: number;
    currency: Currency;
    paymentMethod: PaymentProvider;
    paymentStatus: OrderPaymentStatus;
    orderStatus: OrderStatus;
    stockState: StockState;
    createdAt: Date;
    updatedAt: Date;
}

export interface ManagerOrderListItem extends CustomerOrderListItem {
    customerName: string;
}

export interface SafePaymentSummary {
    provider: PaymentProvider;
    status: PaymentStatus;
    amountMinor: number;
    currency: Currency;
    transactionId: string | null;
    recordedAt: Date;
    updatedAt: Date;
}

export interface SafeRefundSummary {
    status: PaymentStatus;
    amountMinor: number;
    currency: Currency;
    transactionId: string | null;
    failureReason: string;
    recordedAt: Date;
    updatedAt: Date;
}

export interface ScopedOrderDetail extends CustomerOrderListItem {
    customerName?: string;
    delivery: DeliveryAddress;
    paymentSummary: SafePaymentSummary | null;
    refundSummary: SafeRefundSummary | null;
}

export interface OrderDetailActor {
    id: string;
    role: string;
    managerStatus?: string | null;
    assignedStoreId?: string | ObjectId | null;
}

function toPublicOrderItem(item: OrderItemSnapshot): PublicOrderItemSnapshot {
    return {
        productId: item.productId.toString(),
        name: item.name,
        imageUrl: item.imageUrl,
        unit: item.unit,
        qty: item.qty,
        unitPriceMinor: item.unitPriceMinor,
        discountPriceMinor: item.discountPriceMinor ?? null,
        lineTotalMinor: item.lineTotalMinor,
    };
}

function toOrderListItem(order: OrderRecord): CustomerOrderListItem {
    const items = order.items.map(toPublicOrderItem);
    const itemCount = items.reduce((sum, item) => sum + item.qty, 0);

    return {
        id: order._id.toString(),
        checkoutId: order.checkoutId,
        orderNumber: order.orderNumber,
        storeId: order.storeId.toString(),
        storeName: order.storeName,
        items,
        itemCount,
        subtotalMinor: order.subtotalMinor,
        discountMinor: order.discountMinor,
        deliveryFeeMinor: order.deliveryFeeMinor,
        totalMinor: order.totalMinor,
        currency: order.currency,
        paymentMethod: order.paymentMethod,
        paymentStatus: order.paymentStatus,
        orderStatus: order.orderStatus,
        stockState: order.stockState,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
    };
}

async function loadCustomerNamesById(customerIds: ObjectId[]) {
    if (customerIds.length === 0) {
        return new Map<string, string>();
    }

    const uniqueIds = Array.from(
        new Map(customerIds.map((id) => [id.toString(), id])).values(),
    );

    const users = await db
        .collection<{ _id: ObjectId; name?: string }>("user")
        .find({ _id: { $in: uniqueIds } }, { projection: { name: 1 } })
        .toArray();

    return new Map(
        users
            .filter((user) => typeof user.name === "string" && user.name.trim())
            .map((user) => [user._id.toString(), user.name!.trim()]),
    );
}

function buildSafePaymentSummary(
    chargePayment: Payment | undefined,
): SafePaymentSummary | null {
    if (!chargePayment) {
        return null;
    }

    return {
        provider: chargePayment.provider,
        status: chargePayment.status,
        amountMinor: chargePayment.amountMinor,
        currency: chargePayment.currency,
        transactionId: chargePayment.transactionId ?? null,
        recordedAt: chargePayment.recordedAt,
        updatedAt: chargePayment.updatedAt,
    };
}

function buildSafeRefundSummary(
    refundPayment: Payment | undefined,
): SafeRefundSummary | null {
    if (!refundPayment) {
        return null;
    }

    const failureReason =
        refundPayment.status === "REFUND_FAILED"
            ? "Refund could not be completed. Please contact support."
            : "";

    return {
        status: refundPayment.status,
        amountMinor: refundPayment.amountMinor,
        currency: refundPayment.currency,
        transactionId: refundPayment.transactionId ?? null,
        failureReason,
        recordedAt: refundPayment.recordedAt,
        updatedAt: refundPayment.updatedAt,
    };
}

async function listCustomerOrders(
    customerIdValue: string,
    query: OrderListQuery,
): Promise<{ orders: CustomerOrderListItem[]; meta: OrderListMeta }> {
    if (!ObjectId.isValid(customerIdValue)) {
        throw new OrderServiceError(401, "Invalid customer account.");
    }

    const filter: Filter<Omit<OrderRecord, "_id">> = {
        customerId: new ObjectId(customerIdValue),
    };

    if (query.status) {
        filter.orderStatus = query.status;
    }

    const search = query.search?.trim();
    if (search) {
        const fullPattern = new RegExp(escapeRegex(search), "i");
        const orderNumberTerm = search.replace(/^#+/, "");
        const searchConditions: Filter<Omit<OrderRecord, "_id">>[] = [
            { storeName: fullPattern },
        ];
        if (orderNumberTerm) {
            searchConditions.push({
                orderNumber: new RegExp(escapeRegex(orderNumberTerm), "i"),
            });
        }
        filter.$or = searchConditions;
    }

    const skip = (query.page - 1) * query.limit;

    const [orders, total] = await Promise.all([
        orderCollection
            .find(filter)
            .sort({ createdAt: -1, _id: -1 })
            .skip(skip)
            .limit(query.limit)
            .toArray(),
        orderCollection.countDocuments(filter),
    ]);

    return {
        orders: orders.map((order) => toOrderListItem(order as OrderRecord)),
        meta: {
            page: query.page,
            limit: query.limit,
            total,
            totalPages: Math.max(1, Math.ceil(total / query.limit)),
        },
    };
}

async function listManagerOrders(
    assignedStoreId: ObjectId,
    query: OrderListQuery,
): Promise<{ orders: ManagerOrderListItem[]; meta: OrderListMeta }> {
    const filter: Filter<Omit<OrderRecord, "_id">> = {
        storeId: assignedStoreId,
    };

    if (query.status) {
        filter.orderStatus = query.status;
    }

    const search = query.search?.trim();
    if (search) {
        const fullPattern = new RegExp(escapeRegex(search), "i");
        const orderNumberTerm = search.replace(/^#+/, "");
        const matchedUsers = await userCollection
            .find({ name: fullPattern }, { projection: { _id: 1 } })
            .toArray();

        const searchConditions: Filter<Omit<OrderRecord, "_id">>[] = [
            { "delivery.name": fullPattern },
        ];
        if (orderNumberTerm) {
            searchConditions.push({
                orderNumber: new RegExp(escapeRegex(orderNumberTerm), "i"),
            });
        }
        if (matchedUsers.length > 0) {
            searchConditions.push({
                customerId: { $in: matchedUsers.map((user) => user._id) },
            });
        }
        filter.$or = searchConditions;
    }

    const skip = (query.page - 1) * query.limit;

    const [orders, total] = await Promise.all([
        orderCollection
            .find(filter)
            .sort({ createdAt: -1, _id: -1 })
            .skip(skip)
            .limit(query.limit)
            .toArray(),
        orderCollection.countDocuments(filter),
    ]);

    const customerNames = await loadCustomerNamesById(
        orders.map((order) => order.customerId),
    );

    return {
        orders: orders.map((order) => {
            const base = toOrderListItem(order as OrderRecord);
            const customerName =
                customerNames.get(order.customerId.toString()) ??
                order.delivery.name;

            return {
                ...base,
                customerName,
            };
        }),
        meta: {
            page: query.page,
            limit: query.limit,
            total,
            totalPages: Math.max(1, Math.ceil(total / query.limit)),
        },
    };
}

async function getScopedOrderDetail(
    actor: OrderDetailActor,
    orderIdValue: string,
): Promise<ScopedOrderDetail> {
    if (!ObjectId.isValid(actor.id)) {
        throw new OrderServiceError(401, "Invalid account.");
    }
    if (!ObjectId.isValid(orderIdValue)) {
        throw new OrderServiceError(400, "Invalid order ID.");
    }

    let managerStoreId: ObjectId | null = null;
    if (actor.role === "MANAGER") {
        if (actor.managerStatus === "DEACTIVATED") {
            throw new OrderServiceError(
                403,
                "Your Store Manager account has been deactivated.",
            );
        }
        if (actor.managerStatus !== "ACTIVE") {
            throw new OrderServiceError(
                403,
                "Your Store Manager account is awaiting administrator approval.",
            );
        }
        const rawStoreId = actor.assignedStoreId
            ? String(actor.assignedStoreId)
            : "";
        if (!ObjectId.isValid(rawStoreId)) {
            throw new OrderServiceError(
                403,
                "No store is assigned to your account.",
            );
        }
        managerStoreId = new ObjectId(rawStoreId);
        const store = await db
            .collection("stores")
            .findOne({ _id: managerStoreId }, { projection: { _id: 1 } });
        if (!store) {
            throw new OrderServiceError(
                403,
                "No store is assigned to your account.",
            );
        }
    } else if (actor.role !== "CUSTOMER" && actor.role !== "ADMIN") {
        throw new OrderServiceError(403, "Forbidden");
    }

    const order = (await orderCollection.findOne({
        _id: new ObjectId(orderIdValue),
    })) as OrderRecord | null;

    if (!order) {
        throw new OrderServiceError(404, "Order not found.");
    }

    if (actor.role === "CUSTOMER") {
        if (!order.customerId.equals(new ObjectId(actor.id))) {
            throw new OrderServiceError(404, "Order not found.");
        }
    } else if (actor.role === "MANAGER") {
        if (!managerStoreId || !order.storeId.equals(managerStoreId)) {
            throw new OrderServiceError(404, "Order not found.");
        }
    }

    const payments = await paymentCollection
        .find({ orderId: order._id })
        .toArray();
    const chargePayment = payments.find((payment) => payment.type === "CHARGE");
    const refundPayment = payments.find((payment) => payment.type === "REFUND");

    const base = toOrderListItem(order);
    const detail: ScopedOrderDetail = {
        ...base,
        delivery: {
            name: order.delivery.name,
            phone: order.delivery.phone,
            address: order.delivery.address,
        },
        paymentSummary: buildSafePaymentSummary(chargePayment),
        refundSummary: buildSafeRefundSummary(refundPayment),
    };

    if (actor.role === "MANAGER" || actor.role === "ADMIN") {
        const customerNames = await loadCustomerNamesById([order.customerId]);
        detail.customerName =
            customerNames.get(order.customerId.toString()) ??
            order.delivery.name;
    }

    return detail;
}

export default {
    listCustomerOrders,
    listManagerOrders,
    getScopedOrderDetail,
};
