import { ObjectId, type Filter } from "mongodb";
import { orderCollection, type OrderRecord, type OrderStatus } from "../order/order.model.ts";
import { paymentCollection } from "../payment/payment.model.ts";
import { productCollection } from "../product/product.model.ts";
import { storeCollection } from "../store/store.model.ts";
import { userCollection } from "../user/user.model.ts";

const PENDING_ORDER_STATUSES: OrderStatus[] = [
    "PENDING",
    "CONFIRMED",
    "PROCESSING",
    "READY_FOR_DELIVERY",
    "OUT_FOR_DELIVERY",
];

const EXCLUDED_UNPAID_STRIPE_ATTEMPT = {
    paymentMethod: "STRIPE" as const,
    paymentStatus: { $in: ["UNPAID", "FAILED", "CANCELLED"] as const },
};

function buildPlacedOrderFilter(
    scopeFilter: Filter<Omit<OrderRecord, "_id">> = {},
): Filter<Omit<OrderRecord, "_id">> {
    return {
        ...scopeFilter,
        $nor: [EXCLUDED_UNPAID_STRIPE_ATTEMPT],
    };
}

export class AnalyticsServiceError extends Error {
    statusCode: number;

    constructor(statusCode: number, message: string) {
        super(message);
        this.statusCode = statusCode;
    }
}

export interface OrderStatusSeriesItem {
    status: OrderStatus;
    count: number;
}

export interface CustomerRecentOrderItem {
    id: string;
    orderNumber: string;
    checkoutId: string;
    storeId: string;
    storeName: string;
    totalMinor: number;
    currency: string;
    paymentMethod: string;
    paymentStatus: string;
    orderStatus: OrderStatus;
    itemCount: number;
    createdAt: string;
}

export interface CustomerAnalyticsResponse {
    overview: {
        totalOrders: number;
        pendingOrders: number;
        completedOrders: number;
        cancelledOrders: number;
    };
    recentOrders: CustomerRecentOrderItem[];
    statusSeries: OrderStatusSeriesItem[];
}

export interface ManagerDailySalesPoint {
    date: string;
    salesMinor: number;
    orders: number;
}

export interface ManagerInventorySeriesItem {
    state: "HEALTHY" | "LOW_STOCK" | "OUT_OF_STOCK";
    count: number;
}

export interface ManagerAnalyticsResponse {
    overview: {
        total: number;
        available: number;
        lowStock: number;
        outOfStock: number;
        orders: number;
        pending: number;
        completed: number;
        sales: number;
    };
    revenue: {
        grossSalesMinor: number;
        refundsMinor: number;
        netSalesMinor: number;
    };
    orderStatusSeries: OrderStatusSeriesItem[];
    salesSeries: ManagerDailySalesPoint[];
    inventorySeries: ManagerInventorySeriesItem[];
}

export interface AdminDailyRevenuePoint {
    date: string;
    revenueMinor: number;
    refundsMinor: number;
    netRevenueMinor: number;
}

export interface AdminAnalyticsResponse {
    overview: {
        totalCustomers: number;
        totalManagers: number;
        totalStores: number;
        totalProducts: number;
        totalOrders: number;
        pendingOrders: number;
        deliveredOrders: number;
        totalRevenueMinor: number;
    };
    revenue: {
        grossRevenueMinor: number;
        refundsMinor: number;
        netRevenueMinor: number;
    };
    orderStatusSeries: OrderStatusSeriesItem[];
    revenueSeries: AdminDailyRevenuePoint[];
}

interface OrderAggregationFacetRow {
    summary: Array<{
        totalOrders: number;
        pendingOrders: number;
        completedOrders: number;
        cancelledOrders: number;
    }>;
    statusSeries: Array<{
        _id: OrderStatus;
        count: number;
    }>;
}

interface PaymentAggregationFacetRow {
    totals: Array<{
        grossRevenueMinor: number;
        refundsMinor: number;
    }>;
    dailySeries: Array<{
        _id: string;
        revenueMinor: number;
        refundsMinor: number;
    }>;
}

async function aggregateOrderCountsAndSeries(
    scopeFilter: Filter<Omit<OrderRecord, "_id">>,
) {
    const matchFilter = buildPlacedOrderFilter(scopeFilter);

    const rows = await orderCollection
        .aggregate<OrderAggregationFacetRow>([
            { $match: matchFilter },
            {
                $facet: {
                    summary: [
                        {
                            $group: {
                                _id: null,
                                totalOrders: { $sum: 1 },
                                pendingOrders: {
                                    $sum: {
                                        $cond: [
                                            { $in: ["$orderStatus", PENDING_ORDER_STATUSES] },
                                            1,
                                            0,
                                        ],
                                    },
                                },
                                completedOrders: {
                                    $sum: {
                                        $cond: [{ $eq: ["$orderStatus", "DELIVERED"] }, 1, 0],
                                    },
                                },
                                cancelledOrders: {
                                    $sum: {
                                        $cond: [{ $eq: ["$orderStatus", "CANCELLED"] }, 1, 0],
                                    },
                                },
                            },
                        },
                    ],
                    statusSeries: [
                        {
                            $group: {
                                _id: "$orderStatus",
                                count: { $sum: 1 },
                            },
                        },
                        { $sort: { _id: 1 } },
                    ],
                },
            },
        ])
        .toArray();

    const summary = rows[0]?.summary[0];
    const statusSeries: OrderStatusSeriesItem[] = (rows[0]?.statusSeries ?? []).map(
        (entry) => ({
            status: entry._id,
            count: entry.count,
        }),
    );

    return {
        totalOrders: summary?.totalOrders ?? 0,
        pendingOrders: summary?.pendingOrders ?? 0,
        completedOrders: summary?.completedOrders ?? 0,
        cancelledOrders: summary?.cancelledOrders ?? 0,
        statusSeries,
    };
}

async function aggregatePaymentMetricsAndSeries(scopeFilter: Record<string, unknown>) {
    const rows = await paymentCollection
        .aggregate<PaymentAggregationFacetRow>([
            {
                $match: {
                    ...scopeFilter,
                    $or: [
                        { type: "CHARGE", status: "PAID" },
                        { type: "REFUND", status: "REFUNDED" },
                    ],
                },
            },
            {
                $facet: {
                    totals: [
                        {
                            $group: {
                                _id: null,
                                grossRevenueMinor: {
                                    $sum: {
                                        $cond: [
                                            {
                                                $and: [
                                                    { $eq: ["$type", "CHARGE"] },
                                                    { $eq: ["$status", "PAID"] },
                                                ],
                                            },
                                            "$amountMinor",
                                            0,
                                        ],
                                    },
                                },
                                refundsMinor: {
                                    $sum: {
                                        $cond: [
                                            {
                                                $and: [
                                                    { $eq: ["$type", "REFUND"] },
                                                    { $eq: ["$status", "REFUNDED"] },
                                                ],
                                            },
                                            "$amountMinor",
                                            0,
                                        ],
                                    },
                                },
                            },
                        },
                    ],
                    dailySeries: [
                        {
                            $group: {
                                _id: {
                                    $dateToString: {
                                        format: "%Y-%m-%d",
                                        date: { $ifNull: ["$updatedAt", "$recordedAt"] },
                                    },
                                },
                                revenueMinor: {
                                    $sum: {
                                        $cond: [
                                            {
                                                $and: [
                                                    { $eq: ["$type", "CHARGE"] },
                                                    { $eq: ["$status", "PAID"] },
                                                ],
                                            },
                                            "$amountMinor",
                                            0,
                                        ],
                                    },
                                },
                                refundsMinor: {
                                    $sum: {
                                        $cond: [
                                            {
                                                $and: [
                                                    { $eq: ["$type", "REFUND"] },
                                                    { $eq: ["$status", "REFUNDED"] },
                                                ],
                                            },
                                            "$amountMinor",
                                            0,
                                        ],
                                    },
                                },
                            },
                        },
                        { $sort: { _id: 1 } },
                    ],
                },
            },
        ])
        .toArray();

    const totals = rows[0]?.totals[0];
    const grossRevenueMinor = totals?.grossRevenueMinor ?? 0;
    const refundsMinor = totals?.refundsMinor ?? 0;
    const netRevenueMinor = grossRevenueMinor - refundsMinor;

    const dailySeries = (rows[0]?.dailySeries ?? []).map((entry) => ({
        date: entry._id,
        revenueMinor: entry.revenueMinor,
        refundsMinor: entry.refundsMinor,
        netRevenueMinor: entry.revenueMinor - entry.refundsMinor,
    }));

    return {
        grossRevenueMinor,
        refundsMinor,
        netRevenueMinor,
        dailySeries,
    };
}

async function getCustomerAnalytics(
    customerId: string,
): Promise<CustomerAnalyticsResponse> {
    if (!ObjectId.isValid(customerId)) {
        throw new AnalyticsServiceError(401, "Unauthorized");
    }

    const customerObjectId = new ObjectId(customerId);
    const scopeFilter: Filter<Omit<OrderRecord, "_id">> = {
        customerId: customerObjectId,
    };

    const [orderStats, recentOrderRows] = await Promise.all([
        aggregateOrderCountsAndSeries(scopeFilter),
        orderCollection
            .aggregate<{
                _id: ObjectId;
                orderNumber: string;
                checkoutId: string;
                storeId: ObjectId;
                storeName: string;
                totalMinor: number;
                currency: string;
                paymentMethod: string;
                paymentStatus: string;
                orderStatus: OrderStatus;
                itemCount: number;
                createdAt: Date;
            }>([
                { $match: buildPlacedOrderFilter(scopeFilter) },
                { $sort: { createdAt: -1, _id: -1 } },
                { $limit: 5 },
                {
                    $project: {
                        orderNumber: 1,
                        checkoutId: 1,
                        storeId: 1,
                        storeName: 1,
                        totalMinor: 1,
                        currency: 1,
                        paymentMethod: 1,
                        paymentStatus: 1,
                        orderStatus: 1,
                        itemCount: { $sum: "$items.qty" },
                        createdAt: 1,
                    },
                },
            ])
            .toArray(),
    ]);

    return {
        overview: {
            totalOrders: orderStats.totalOrders,
            pendingOrders: orderStats.pendingOrders,
            completedOrders: orderStats.completedOrders,
            cancelledOrders: orderStats.cancelledOrders,
        },
        recentOrders: recentOrderRows.map((order) => ({
            id: order._id.toString(),
            orderNumber: order.orderNumber,
            checkoutId: order.checkoutId,
            storeId: order.storeId.toString(),
            storeName: order.storeName,
            totalMinor: order.totalMinor,
            currency: order.currency,
            paymentMethod: order.paymentMethod,
            paymentStatus: order.paymentStatus,
            orderStatus: order.orderStatus,
            itemCount: order.itemCount ?? 0,
            createdAt: order.createdAt.toISOString(),
        })),
        statusSeries: orderStats.statusSeries,
    };
}

async function getManagerAnalytics(
    storeId: ObjectId,
): Promise<ManagerAnalyticsResponse> {
    const [inventoryRows, orderStats, paymentStats, dailyOrderRows] =
        await Promise.all([
            productCollection
                .aggregate<{
                    total: number;
                    available: number;
                    healthyStock: number;
                    lowStock: number;
                    outOfStock: number;
                }>([
                    { $match: { storeId, isDeleted: false } },
                    {
                        $group: {
                            _id: null,
                            total: { $sum: 1 },
                            available: {
                                $sum: { $cond: [{ $gt: ["$stock", 0] }, 1, 0] },
                            },
                            healthyStock: {
                                $sum: { $cond: [{ $gt: ["$stock", 5] }, 1, 0] },
                            },
                            lowStock: {
                                $sum: {
                                    $cond: [
                                        {
                                            $and: [
                                                { $gte: ["$stock", 1] },
                                                { $lte: ["$stock", 5] },
                                            ],
                                        },
                                        1,
                                        0,
                                    ],
                                },
                            },
                            outOfStock: {
                                $sum: { $cond: [{ $eq: ["$stock", 0] }, 1, 0] },
                            },
                        },
                    },
                ])
                .toArray(),
            aggregateOrderCountsAndSeries({ storeId }),
            aggregatePaymentMetricsAndSeries({ storeId }),
            orderCollection
                .aggregate<{ _id: string; orders: number }>([
                    { $match: buildPlacedOrderFilter({ storeId }) },
                    {
                        $group: {
                            _id: {
                                $dateToString: {
                                    format: "%Y-%m-%d",
                                    date: "$createdAt",
                                },
                            },
                            orders: { $sum: 1 },
                        },
                    },
                    { $sort: { _id: 1 } },
                ])
                .toArray(),
        ]);

    const inventory = inventoryRows[0] ?? {
        total: 0,
        available: 0,
        healthyStock: 0,
        lowStock: 0,
        outOfStock: 0,
    };

    const dailyOrdersMap = new Map<string, number>();
    for (const row of dailyOrderRows) {
        dailyOrdersMap.set(row._id, row.orders);
    }

    const dailySalesMap = new Map<string, number>();
    for (const point of paymentStats.dailySeries) {
        dailySalesMap.set(point.date, point.revenueMinor);
    }

    const allDates = Array.from(
        new Set([...dailyOrdersMap.keys(), ...dailySalesMap.keys()]),
    ).sort();

    const salesSeries: ManagerDailySalesPoint[] = allDates.map((date) => ({
        date,
        salesMinor: dailySalesMap.get(date) ?? 0,
        orders: dailyOrdersMap.get(date) ?? 0,
    }));

    const inventorySeries: ManagerInventorySeriesItem[] =
        inventory.total === 0
            ? []
            : [
                  { state: "HEALTHY", count: inventory.healthyStock },
                  { state: "LOW_STOCK", count: inventory.lowStock },
                  { state: "OUT_OF_STOCK", count: inventory.outOfStock },
              ];

    return {
        overview: {
            total: inventory.total,
            available: inventory.available,
            lowStock: inventory.lowStock,
            outOfStock: inventory.outOfStock,
            orders: orderStats.totalOrders,
            pending: orderStats.pendingOrders,
            completed: orderStats.completedOrders,
            sales: paymentStats.grossRevenueMinor,
        },
        revenue: {
            grossSalesMinor: paymentStats.grossRevenueMinor,
            refundsMinor: paymentStats.refundsMinor,
            netSalesMinor: paymentStats.netRevenueMinor,
        },
        orderStatusSeries: orderStats.statusSeries,
        salesSeries,
        inventorySeries,
    };
}

async function getAdminAnalytics(): Promise<AdminAnalyticsResponse> {
    const [userRows, storeRows, productRows, orderStats, paymentStats] =
        await Promise.all([
            userCollection
                .aggregate<{
                    totalCustomers: number;
                    totalManagers: number;
                }>([
                    {
                        $group: {
                            _id: null,
                            totalCustomers: {
                                $sum: {
                                    $cond: [{ $eq: ["$role", "CUSTOMER"] }, 1, 0],
                                },
                            },
                            totalManagers: {
                                $sum: {
                                    $cond: [{ $eq: ["$role", "MANAGER"] }, 1, 0],
                                },
                            },
                        },
                    },
                ])
                .toArray(),
            storeCollection
                .aggregate<{ totalStores: number }>([
                    { $group: { _id: null, totalStores: { $sum: 1 } } },
                ])
                .toArray(),
            productCollection
                .aggregate<{ totalProducts: number }>([
                    { $match: { isDeleted: false } },
                    { $group: { _id: null, totalProducts: { $sum: 1 } } },
                ])
                .toArray(),
            aggregateOrderCountsAndSeries({}),
            aggregatePaymentMetricsAndSeries({}),
        ]);

    const userCounts = userRows[0] ?? {
        totalCustomers: 0,
        totalManagers: 0,
    };
    const totalStores = storeRows[0]?.totalStores ?? 0;
    const totalProducts = productRows[0]?.totalProducts ?? 0;

    return {
        overview: {
            totalCustomers: userCounts.totalCustomers,
            totalManagers: userCounts.totalManagers,
            totalStores,
            totalProducts,
            totalOrders: orderStats.totalOrders,
            pendingOrders: orderStats.pendingOrders,
            deliveredOrders: orderStats.completedOrders,
            totalRevenueMinor: paymentStats.grossRevenueMinor,
        },
        revenue: {
            grossRevenueMinor: paymentStats.grossRevenueMinor,
            refundsMinor: paymentStats.refundsMinor,
            netRevenueMinor: paymentStats.netRevenueMinor,
        },
        orderStatusSeries: orderStats.statusSeries,
        revenueSeries: paymentStats.dailySeries,
    };
}

export default {
    getCustomerAnalytics,
    getManagerAnalytics,
    getAdminAnalytics,
};
