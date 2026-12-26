import assert from "node:assert/strict";
import http from "node:http";
import { after, afterEach, beforeEach, describe, it, mock } from "node:test";
import { ObjectId } from "mongodb";

process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/greenbasket_test";
process.env.MONGODB_DB_NAME = "greenbasket_test";
process.env.BETTER_AUTH_SECRET =
    process.env.BETTER_AUTH_SECRET || "test-secret-key-for-unit-tests-only";

const { default: app } = await import("../../app.ts");
const { auth } = await import("../../config/auth.ts");
const { client, db, disconnectFromMongoDB } = await import("../../config/db.ts");
const { orderCollection } = await import("../order/order.model.ts");
const { paymentCollection } = await import("../payment/payment.model.ts");
const { productCollection } = await import("../product/product.model.ts");
const { storeCollection } = await import("../store/store.model.ts");
const { userCollection } = await import("../user/user.model.ts");
const { default: analyticsService } = await import("./analytics.service.ts");

function stubAggregate(
    collection: { aggregate: Function },
    responder: (pipeline: Array<Record<string, unknown>>, callIndex: number) => unknown[],
) {
    let callIndex = 0;
    mock.method(collection, "aggregate", (pipeline: Array<Record<string, unknown>>) => {
        const result = responder(pipeline, callIndex++);
        return {
            async toArray() {
                return result;
            },
        };
    });
}

function mockAuthUser(user: {
    id: ObjectId;
    role: string;
    managerStatus?: string | null;
    assignedStoreId?: ObjectId | null;
    storeIsActive?: boolean;
}) {
    mock.method(auth.api, "getSession", async () => ({
        user: { id: user.id.toString() },
    }));
    mock.method(db, "collection", (name: string) => ({
        async findOne() {
            if (name === "user") {
                return {
                    _id: user.id,
                    role: user.role,
                    managerStatus: user.managerStatus ?? null,
                    assignedStoreId: user.assignedStoreId ?? null,
                };
            }
            if (name === "stores" && user.assignedStoreId) {
                return {
                    _id: user.assignedStoreId,
                    isActive: user.storeIsActive ?? true,
                };
            }
            return null;
        },
    }));
}

async function sendRequest(path: string, cookie = "session=valid") {
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
            headers: cookie ? { cookie } : {},
        });
        const body = (await response.json()) as Record<string, unknown>;
        return { status: response.status, body };
    } finally {
        await new Promise<void>((resolve, reject) =>
            server.close((err) => (err ? reject(err) : resolve())),
        );
    }
}

describe("S18 Dashboard Analytics APIs", () => {
    after(async () => {
        await disconnectFromMongoDB();
    });

    afterEach(() => {
        mock.restoreAll();
    });

    beforeEach(() => {
        mock.method(client, "connect", async () => client);
    });

    it("maps customer, manager, and admin metrics, revenue, inventory buckets, and chart series", async () => {
        const customerId = new ObjectId();
        const storeId = new ObjectId();
        const orderId = new ObjectId();
        const createdAt = new Date("2026-12-20T10:00:00.000Z");

        const capturedMatches: Array<Record<string, unknown>> = [];

        stubAggregate(orderCollection, (pipeline, index) => {
            capturedMatches.push((pipeline[0]?.$match ?? {}) as Record<string, unknown>);
            if (index === 0) {
                return [{
                    summary: [{ totalOrders: 4, pendingOrders: 1, completedOrders: 1, cancelledOrders: 2 }],
                    statusSeries: [{ _id: "CANCELLED", count: 2 }, { _id: "DELIVERED", count: 1 }, { _id: "PENDING", count: 1 }],
                }];
            }
            if (index === 1) {
                return [{
                    _id: orderId,
                    orderNumber: "GB-1001",
                    checkoutId: "chk_1",
                    storeId,
                    storeName: "Fresh Mart",
                    totalMinor: 30000,
                    currency: "BDT",
                    paymentMethod: "STRIPE",
                    paymentStatus: "PAID",
                    orderStatus: "DELIVERED",
                    itemCount: 3,
                    createdAt,
                }];
            }
            if (index === 2 || index === 4) {
                return [{
                    summary: [{ totalOrders: 5, pendingOrders: 2, completedOrders: 2, cancelledOrders: 1 }],
                    statusSeries: [{ _id: "DELIVERED", count: 2 }, { _id: "PENDING", count: 2 }, { _id: "CANCELLED", count: 1 }],
                }];
            }
            return [{ _id: "2026-12-20", orders: 2 }, { _id: "2026-12-21", orders: 3 }];
        });

        stubAggregate(productCollection, (pipeline) => {
            const match = (pipeline[0]?.$match ?? {}) as Record<string, unknown>;
            capturedMatches.push(match);
            if ("storeId" in match) {
                return [{ total: 5, available: 4, healthyStock: 2, lowStock: 2, outOfStock: 1 }];
            }
            return [{ totalProducts: 5 }];
        });

        stubAggregate(paymentCollection, (pipeline) => {
            capturedMatches.push((pipeline[0]?.$match ?? {}) as Record<string, unknown>);
            return [{
                totals: [{ grossRevenueMinor: 90000, refundsMinor: 20000 }],
                dailySeries: [{ _id: "2026-12-20", revenueMinor: 50000, refundsMinor: 0 }],
            }];
        });

        stubAggregate(userCollection, () => [{ totalCustomers: 2, totalManagers: 2 }]);
        stubAggregate(storeCollection, () => [{ totalStores: 2 }]);

        const customer = await analyticsService.getCustomerAnalytics(customerId.toString());
        assert.deepEqual(customer.overview, {
            totalOrders: 4,
            pendingOrders: 1,
            completedOrders: 1,
            cancelledOrders: 2,
        });
        assert.equal(customer.recentOrders[0]?.id, orderId.toString());
        assert.equal(customer.recentOrders[0]?.itemCount, 3);
        assert.equal(customer.recentOrders[0]?.createdAt, createdAt.toISOString());
        assert.deepEqual(customer.statusSeries, [
            { status: "CANCELLED", count: 2 },
            { status: "DELIVERED", count: 1 },
            { status: "PENDING", count: 1 },
        ]);

        const manager = await analyticsService.getManagerAnalytics(storeId);
        assert.deepEqual(manager.overview, {
            total: 5,
            available: 4,
            lowStock: 2,
            outOfStock: 1,
            orders: 5,
            pending: 2,
            completed: 2,
            sales: 90000,
        });
        assert.deepEqual(manager.revenue, {
            grossSalesMinor: 90000,
            refundsMinor: 20000,
            netSalesMinor: 70000,
        });
        assert.deepEqual(manager.inventorySeries, [
            { state: "HEALTHY", count: 2 },
            { state: "LOW_STOCK", count: 2 },
            { state: "OUT_OF_STOCK", count: 1 },
        ]);
        assert.deepEqual(manager.salesSeries, [
            { date: "2026-12-20", salesMinor: 50000, orders: 2 },
            { date: "2026-12-21", salesMinor: 0, orders: 3 },
        ]);

        const admin = await analyticsService.getAdminAnalytics();
        assert.deepEqual(admin.overview, {
            totalCustomers: 2,
            totalManagers: 2,
            totalStores: 2,
            totalProducts: 5,
            totalOrders: 5,
            pendingOrders: 2,
            deliveredOrders: 2,
            totalRevenueMinor: 90000,
        });
        assert.deepEqual(admin.revenue, {
            grossRevenueMinor: 90000,
            refundsMinor: 20000,
            netRevenueMinor: 70000,
        });
        assert.deepEqual(admin.revenueSeries, [
            { date: "2026-12-20", revenueMinor: 50000, refundsMinor: 0, netRevenueMinor: 50000 },
        ]);

        assert.ok(Array.isArray(capturedMatches[0]?.$nor));
    });

    it("returns zero values and empty chart series when database has no records", async () => {
        for (const col of [userCollection, storeCollection, productCollection, orderCollection, paymentCollection]) {
            stubAggregate(col, () => []);
        }

        const [customer, manager, admin] = await Promise.all([
            analyticsService.getCustomerAnalytics(new ObjectId().toString()),
            analyticsService.getManagerAnalytics(new ObjectId()),
            analyticsService.getAdminAnalytics(),
        ]);

        assert.deepEqual(customer, {
            overview: { totalOrders: 0, pendingOrders: 0, completedOrders: 0, cancelledOrders: 0 },
            recentOrders: [],
            statusSeries: [],
        });
        assert.deepEqual(manager, {
            overview: { total: 0, available: 0, lowStock: 0, outOfStock: 0, orders: 0, pending: 0, completed: 0, sales: 0 },
            revenue: { grossSalesMinor: 0, refundsMinor: 0, netSalesMinor: 0 },
            orderStatusSeries: [],
            salesSeries: [],
            inventorySeries: [],
        });
        assert.deepEqual(admin, {
            overview: { totalCustomers: 0, totalManagers: 0, totalStores: 0, totalProducts: 0, totalOrders: 0, pendingOrders: 0, deliveredOrders: 0, totalRevenueMinor: 0 },
            revenue: { grossRevenueMinor: 0, refundsMinor: 0, netRevenueMinor: 0 },
            orderStatusSeries: [],
            revenueSeries: [],
        });
    });

    it("enforces authentication, role isolation, manager status/assignment, and spoofed query protection", async () => {
        const userId = new ObjectId();
        const storeId = new ObjectId();
        const spoofedId = new ObjectId();

        mock.method(auth.api, "getSession", async () => null);
        assert.equal((await sendRequest("/api/v1/analytics/customer", "")).status, 401);

        mock.restoreAll();
        mock.method(client, "connect", async () => client);
        let seenCustomerId = "";
        stubAggregate(orderCollection, (pipeline) => {
            const match = pipeline[0]?.$match as { customerId?: ObjectId } | undefined;
            if (match?.customerId) seenCustomerId = match.customerId.toString();
            return [];
        });
        mockAuthUser({ id: userId, role: "CUSTOMER" });
        assert.equal((await sendRequest("/api/v1/analytics/manager")).status, 403);
        assert.equal((await sendRequest("/api/v1/analytics/admin")).status, 403);
        assert.equal((await sendRequest(`/api/v1/analytics/customer?customerId=${spoofedId}`)).status, 200);
        assert.equal(seenCustomerId, userId.toString());

        for (const state of [
            { managerStatus: "PENDING", assignedStoreId: storeId },
            { managerStatus: "DEACTIVATED", assignedStoreId: storeId },
            { managerStatus: "ACTIVE", assignedStoreId: null },
        ]) {
            mock.restoreAll();
            mock.method(client, "connect", async () => client);
            mockAuthUser({ id: userId, role: "MANAGER", ...state });
            assert.equal((await sendRequest("/api/v1/analytics/manager")).status, 403);
        }

        mock.restoreAll();
        mock.method(client, "connect", async () => client);
        let seenStoreId = "";
        stubAggregate(productCollection, (pipeline) => {
            const match = pipeline[0]?.$match as { storeId?: ObjectId } | undefined;
            if (match?.storeId) seenStoreId = match.storeId.toString();
            return [];
        });
        stubAggregate(orderCollection, () => []);
        stubAggregate(paymentCollection, () => []);
        mockAuthUser({ id: userId, role: "MANAGER", managerStatus: "ACTIVE", assignedStoreId: storeId, storeIsActive: false });
        assert.equal((await sendRequest("/api/v1/analytics/customer")).status, 403);
        assert.equal((await sendRequest("/api/v1/analytics/admin")).status, 403);
        assert.equal((await sendRequest(`/api/v1/analytics/manager?storeId=${spoofedId}`)).status, 200);
        assert.equal(seenStoreId, storeId.toString());

        mock.restoreAll();
        mock.method(client, "connect", async () => client);
        for (const col of [userCollection, storeCollection, productCollection, orderCollection, paymentCollection]) {
            stubAggregate(col, () => []);
        }
        mockAuthUser({ id: userId, role: "ADMIN" });
        assert.equal((await sendRequest("/api/v1/analytics/customer")).status, 403);
        assert.equal((await sendRequest("/api/v1/analytics/manager")).status, 403);
        assert.equal((await sendRequest("/api/v1/analytics/admin")).status, 200);
    });
});
