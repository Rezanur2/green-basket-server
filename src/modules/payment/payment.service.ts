import { ObjectId, type Filter } from "mongodb";
import { userCollection } from "../user/user.model.ts";
import {
    paymentCollection,
    type Currency,
    type Payment,
    type PaymentProvider,
    type PaymentStatus,
    type PaymentType,
} from "./payment.model.ts";

export const VALID_PAYMENT_STATUSES: readonly PaymentStatus[] = [
    "PENDING",
    "PAID",
    "FAILED",
    "CANCELLED",
    "REFUND_PENDING",
    "REFUNDED",
    "REFUND_FAILED",
];

export const VALID_PAYMENT_TYPES: readonly PaymentType[] = [
    "CHARGE",
    "REFUND",
];

export class PaymentServiceError extends Error {
    statusCode: number;

    constructor(statusCode: number, message: string) {
        super(message);
        this.statusCode = statusCode;
    }
}

export interface AdminTransactionsQuery {
    page: number;
    limit: number;
    status?: PaymentStatus;
    type?: PaymentType;
    search?: string;
}

function escapeRegex(value: string) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface AdminTransactionListItem {
    id: string;
    transactionId: string | null;
    orderId: string;
    orderNumber: string;
    checkoutId: string;
    customerId: string;
    customerName: string;
    storeId: string;
    provider: PaymentProvider;
    type: PaymentType;
    amountMinor: number;
    currency: Currency;
    status: PaymentStatus;
    failureReason: string;
    recordedAt: string;
    updatedAt: string;
}

export interface AdminTransactionListMeta {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
}

const loadAllPayments = async () => {
    const cursor = paymentCollection.find();
    return cursor.toArray();
};

async function listAdminTransactions(
    query: AdminTransactionsQuery,
): Promise<{
    transactions: AdminTransactionListItem[];
    meta: AdminTransactionListMeta;
}> {
    const filter: Filter<Payment> = {};

    if (query.status) {
        filter.status = query.status;
    }
    if (query.type) {
        filter.type = query.type;
    }

    const search = query.search?.trim();
    if (search) {
        const fullPattern = new RegExp(escapeRegex(search), "i");
        const orderNumberTerm = search.replace(/^#+/, "");
        const matchedUsers = await userCollection
            .find({ name: fullPattern }, { projection: { _id: 1 } })
            .toArray();

        const searchConditions: Filter<Payment>[] = [
            { transactionId: fullPattern },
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

    if (!Number.isSafeInteger(skip) || skip < 0) {
        throw new PaymentServiceError(400, "Invalid pagination parameter.");
    }

    const [payments, total] = await Promise.all([
        paymentCollection
            .find(filter)
            .sort({ recordedAt: -1, _id: -1 })
            .skip(skip)
            .limit(query.limit)
            .toArray(),
        paymentCollection.countDocuments(filter),
    ]);

    const uniqueCustomerIds = Array.from(
        new Set(payments.map((payment) => payment.customerId.toString())),
    ).map((id) => new ObjectId(id));

    const customerNameMap = new Map<string, string>();
    if (uniqueCustomerIds.length > 0) {
        const users = await userCollection
            .find(
                { _id: { $in: uniqueCustomerIds } },
                { projection: { name: 1 } },
            )
            .toArray();

        for (const user of users) {
            customerNameMap.set(user._id.toString(), user.name);
        }
    }

    const transactions: AdminTransactionListItem[] = payments.map((payment) => ({
        id: payment._id ? payment._id.toString() : "",
        transactionId: payment.transactionId ?? null,
        orderId: payment.orderId.toString(),
        orderNumber: payment.orderNumber,
        checkoutId: payment.checkoutId,
        customerId: payment.customerId.toString(),
        customerName:
            customerNameMap.get(payment.customerId.toString()) ?? "Customer",
        storeId: payment.storeId.toString(),
        provider: payment.provider,
        type: payment.type,
        amountMinor: payment.amountMinor,
        currency: payment.currency,
        status: payment.status,
        failureReason: payment.failureReason ?? "",
        recordedAt: payment.recordedAt.toISOString(),
        updatedAt: payment.updatedAt.toISOString(),
    }));

    return {
        transactions,
        meta: {
            page: query.page,
            limit: query.limit,
            total,
            totalPages: Math.max(1, Math.ceil(total / query.limit)),
        },
    };
}

export default {
    loadAllPayments,
    listAdminTransactions,
};
