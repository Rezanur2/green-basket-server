import assert from "node:assert/strict";
import http from "node:http";
import { after, afterEach, beforeEach, describe, it, mock } from "node:test";
import { ObjectId } from "mongodb";

process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/greenbasket_test";
process.env.MONGODB_DB_NAME = "greenbasket_test";
process.env.BETTER_AUTH_SECRET =
    process.env.BETTER_AUTH_SECRET || "test-secret-key-for-unit-tests-only";

const { default: app } = await import("../../app.ts");
const { client, db, disconnectFromMongoDB } = await import("../../config/db.ts");
const { requireActiveManager, requireAssignedManagerForOrders } = await import(
    "../../middleware/auth.ts"
);
const { paymentCollection } = await import("../payment/payment.model.ts");
const { userCollection } = await import("../user/user.model.ts");
const { OrderController } = await import("./order.controller.ts");
const { orderCollection } = await import("./order.model.ts");
const { default: orderQueryService } = await import("./order-query.service.ts");
type OrderRecord = import("./order.model.ts").OrderRecord;

function makeOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
    const id = overrides._id ?? new ObjectId();
    const customerId = overrides.customerId ?? new ObjectId();
    const storeId = overrides.storeId ?? new ObjectId();
    const now = new Date("2026-12-26T05:00:00.000Z");

    return {
        _id: id,
        checkoutId: "chk_test_1",
        orderNumber: "GB-2026-000001",
        idempotencyKey: "secret-idem-key",
        customerId,
        storeId,
        storeName: "Fresh Mart",
        items: [
            {
                productId: new ObjectId(),
                name: "Organic Apples",
                imageUrl: "https://example.com/apple.jpg",
                unit: "1 kg",
                qty: 2,
                unitPriceMinor: 15000,
                discountPriceMinor: 12000,
                lineTotalMinor: 24000,
                cartItemAddedAt: now,
            },
        ],
        delivery: {
            name: "Alice Customer",
            phone: "01700000000",
            address: "12 Green Road, Dhaka",
        },
        subtotalMinor: 24000,
        discountMinor: 6000,
        deliveryFeeMinor: 6000,
        totalMinor: 30000,
        currency: "BDT",
        paymentMethod: "STRIPE",
        paymentStatus: "PAID",
        orderStatus: "CONFIRMED",
        stockState: "FINALIZED",
        reservationExpiresAt: now,
        stripeSessionId: "cs_test_secret_123",
        stripeCreationState: "CREATED",
        createdAt: now,
        updatedAt: now,
        ...overrides,
    };
}

function mockCursor<T>(rows: T[]) {
    return {
        sort() {
            return this;
        },
        skip() {
            return this;
        },
        limit() {
            return this;
        },
        async toArray() {
            return rows;
        },
    };
}

function createMockRes() {
    const res = {
        statusCode: 200,
        body: null as unknown,
        locals: {} as Record<string, unknown>,
        status(code: number) {
            this.statusCode = code;
            return this;
        },
        json(payload: unknown) {
            this.body = payload;
            return this;
        },
    };
    return res;
}

describe("S16.1 Scoped Order Read APIs", () => {
    after(async () => {
        await disconnectFromMongoDB();
    });

    afterEach(() => {
        mock.restoreAll();
    });

    beforeEach(() => {
        mock.method(client, "connect", async () => client);
    });

    it("lists only customer-owned orders and strips internal fields", async () => {
        const customerId = new ObjectId();
        const order = makeOrder({ customerId });

        let capturedFilter: Record<string, unknown> | undefined;
        mock.method(orderCollection, "find", (filter: Record<string, unknown>) => {
            capturedFilter = filter;
            return mockCursor([order]);
        });
        mock.method(orderCollection, "countDocuments", async () => 1);

        const result = await orderQueryService.listCustomerOrders(
            customerId.toString(),
            { page: 1, limit: 10 },
        );

        assert.equal((capturedFilter?.customerId as ObjectId).toString(), customerId.toString());
        assert.equal(result.orders.length, 1);
        assert.equal(result.meta.total, 1);
        assert.equal(result.meta.totalPages, 1);

        const serialized = result.orders[0] as unknown as Record<string, unknown>;
        assert.equal(serialized.idempotencyKey, undefined);
        assert.equal(serialized.stripeSessionId, undefined);
        assert.equal(serialized.stripeCreationState, undefined);
        assert.equal(serialized.orderNumber, "GB-2026-000001");
        assert.equal(serialized.itemCount, 2);
        assert.equal(
            (result.orders[0].items[0] as unknown as Record<string, unknown>).cartItemAddedAt,
            undefined,
        );
    });

    it("returns empty list with totalPages=1 when customer has no orders", async () => {
        const customerId = new ObjectId();
        mock.method(orderCollection, "find", () => mockCursor([]));
        mock.method(orderCollection, "countDocuments", async () => 0);

        const result = await orderQueryService.listCustomerOrders(
            customerId.toString(),
            { page: 1, limit: 10, status: "DELIVERED" },
        );

        assert.deepEqual(result.orders, []);
        assert.deepEqual(result.meta, {
            page: 1,
            limit: 10,
            total: 0,
            totalPages: 1,
        });
    });

    it("lists assigned-store orders with customerName for manager", async () => {
        const storeId = new ObjectId();
        const customerId = new ObjectId();
        const order = makeOrder({ storeId, customerId });

        let capturedFilter: Record<string, unknown> | undefined;
        mock.method(orderCollection, "find", (filter: Record<string, unknown>) => {
            capturedFilter = filter;
            return mockCursor([order]);
        });
        mock.method(orderCollection, "countDocuments", async () => 1);
        mock.method(db, "collection", () => ({
            find: () => ({
                toArray: async () => [{ _id: customerId, name: "Account Alice" }],
            }),
        }));

        const result = await orderQueryService.listManagerOrders(storeId, {
            page: 1,
            limit: 10,
        });

        assert.equal((capturedFilter?.storeId as ObjectId).toString(), storeId.toString());
        assert.equal(result.orders.length, 1);
        assert.equal(result.orders[0].customerName, "Account Alice");
    });

    it("returns 404 when customer or manager accesses another order", async () => {
        const ownerId = new ObjectId();
        const otherCustomerId = new ObjectId();
        const storeId = new ObjectId();
        const otherStoreId = new ObjectId();
        const order = makeOrder({ customerId: ownerId, storeId });

        mock.method(orderCollection, "findOne", async () => order);
        mock.method(db, "collection", () => ({
            findOne: async () => ({ _id: otherStoreId, isActive: true }),
        }));

        await assert.rejects(
            () =>
                orderQueryService.getScopedOrderDetail(
                    { id: otherCustomerId.toString(), role: "CUSTOMER" },
                    order._id.toString(),
                ),
            (err: { statusCode?: number }) => err.statusCode === 404,
        );

        await assert.rejects(
            () =>
                orderQueryService.getScopedOrderDetail(
                    {
                        id: new ObjectId().toString(),
                        role: "MANAGER",
                        managerStatus: "ACTIVE",
                        assignedStoreId: otherStoreId,
                    },
                    order._id.toString(),
                ),
            (err: { statusCode?: number }) => err.statusCode === 404,
        );
    });

    it("allows admin detail access with safe payment and refund summaries", async () => {
        const customerId = new ObjectId();
        const order = makeOrder({ customerId });

        mock.method(orderCollection, "findOne", async () => order);
        mock.method(paymentCollection, "find", () => ({
            toArray: async () => [
                {
                    orderId: order._id,
                    checkoutId: order.checkoutId,
                    orderNumber: order.orderNumber,
                    customerId,
                    storeId: order.storeId,
                    provider: "STRIPE",
                    type: "CHARGE",
                    status: "PAID",
                    amountMinor: 30000,
                    currency: "BDT",
                    transactionId: "pi_test_123",
                    recordedAt: order.createdAt,
                    updatedAt: order.updatedAt,
                },
                {
                    orderId: order._id,
                    checkoutId: order.checkoutId,
                    orderNumber: order.orderNumber,
                    customerId,
                    storeId: order.storeId,
                    provider: "STRIPE",
                    type: "REFUND",
                    status: "REFUND_FAILED",
                    amountMinor: 30000,
                    currency: "BDT",
                    transactionId: null,
                    refundAttempt: 1,
                    failureReason: "Card expired",
                    recordedAt: order.createdAt,
                    updatedAt: order.updatedAt,
                },
            ],
        }));
        mock.method(db, "collection", () => ({
            find: () => ({
                toArray: async () => [{ _id: customerId, name: "Alice" }],
            }),
        }));

        const detail = await orderQueryService.getScopedOrderDetail(
            { id: new ObjectId().toString(), role: "ADMIN" },
            order._id.toString(),
        );

        assert.equal(detail.customerName, "Alice");
        assert.equal(detail.paymentSummary?.transactionId, "pi_test_123");
        assert.equal(detail.refundSummary?.status, "REFUND_FAILED");
        assert.equal(
            detail.refundSummary?.failureReason,
            "Refund could not be completed. Please contact support.",
        );
        assert.equal(
            (detail.refundSummary as unknown as Record<string, unknown>).refundAttempt,
            undefined,
        );
    });

    it("returns paymentSummary: null when CHARGE record is missing", async () => {
        const customerId = new ObjectId();
        const order = makeOrder({ customerId });

        mock.method(orderCollection, "findOne", async () => order);
        mock.method(paymentCollection, "find", () => ({
            toArray: async () => [],
        }));

        const detail = await orderQueryService.getScopedOrderDetail(
            { id: customerId.toString(), role: "CUSTOMER" },
            order._id.toString(),
        );

        assert.equal(detail.paymentSummary, null);
        assert.equal(detail.refundSummary, null);
    });

    it("rejects manager detail when assigned store does not exist and allows inactive store", async () => {
        const storeId = new ObjectId();
        const order = makeOrder({ storeId });

        mock.method(orderCollection, "findOne", async () => order);
        mock.method(paymentCollection, "find", () => ({
            toArray: async () => [],
        }));

        let storeExists = false;
        mock.method(db, "collection", (name: string) => {
            if (name === "stores") {
                return {
                    findOne: async () =>
                        storeExists ? { _id: storeId, isActive: false } : null,
                };
            }
            return {
                find: () => ({
                    toArray: async () => [],
                }),
            };
        });

        await assert.rejects(
            () =>
                orderQueryService.getScopedOrderDetail(
                    {
                        id: new ObjectId().toString(),
                        role: "MANAGER",
                        managerStatus: "ACTIVE",
                        assignedStoreId: storeId,
                    },
                    order._id.toString(),
                ),
            (err: { statusCode?: number }) => err.statusCode === 403,
        );

        storeExists = true;
        const detail = await orderQueryService.getScopedOrderDetail(
            {
                id: new ObjectId().toString(),
                role: "MANAGER",
                managerStatus: "ACTIVE",
                assignedStoreId: storeId,
            },
            order._id.toString(),
        );
        assert.equal(detail.id, order._id.toString());
    });

    it("allows active manager with inactive store for orders but preserves product block", async () => {
        const storeId = new ObjectId();
        mock.method(db, "collection", () => ({
            findOne: async () => ({ _id: storeId, isActive: false }),
        }));

        const req = {} as never;
        const orderRes = createMockRes();
        orderRes.locals.user = {
            id: new ObjectId().toString(),
            role: "MANAGER",
            managerStatus: "ACTIVE",
            assignedStoreId: storeId,
        };
        let orderNextCalled = false;
        await requireAssignedManagerForOrders(req, orderRes as never, () => {
            orderNextCalled = true;
        });
        assert.equal(orderNextCalled, true);
        assert.equal((orderRes.locals.assignedStoreId as ObjectId).toString(), storeId.toString());

        const productRes = createMockRes();
        productRes.locals.user = orderRes.locals.user;
        let productNextCalled = false;
        await requireActiveManager(req, productRes as never, () => {
            productNextCalled = true;
        });
        assert.equal(productNextCalled, false);
        assert.equal(productRes.statusCode, 403);
    });

    it("blocks deactivated or unassigned managers", async () => {
        const req = {} as never;

        const deactivatedRes = createMockRes();
        deactivatedRes.locals.user = {
            id: new ObjectId().toString(),
            role: "MANAGER",
            managerStatus: "DEACTIVATED",
            assignedStoreId: new ObjectId(),
        };
        await requireAssignedManagerForOrders(req, deactivatedRes as never, () => {});
        assert.equal(deactivatedRes.statusCode, 403);

        const unassignedRes = createMockRes();
        unassignedRes.locals.user = {
            id: new ObjectId().toString(),
            role: "MANAGER",
            managerStatus: "ACTIVE",
            assignedStoreId: null,
        };
        await requireAssignedManagerForOrders(req, unassignedRes as never, () => {});
        assert.equal(unassignedRes.statusCode, 403);
    });

    it("rejects invalid status filter, pagination formats, unsafe skip, and ObjectId", async () => {
        const invalidQueries = [
            { status: "BOGUS" },
            { page: "0" },
            { page: ["1"] },
            { page: "1.5" },
            { page: "1e2" },
            { page: "9007199254740992" },
            { limit: "1.5" },
            { page: "9007199254740991", limit: "2" },
        ];

        for (const query of invalidQueries) {
            const nextErrors: unknown[] = [];
            await OrderController.getMyOrders(
                { query } as never,
                { locals: { user: { id: new ObjectId().toString() } } } as never,
                (err) => nextErrors.push(err),
            );
            assert.equal(
                (nextErrors[0] as { statusCode: number }).statusCode,
                400,
                `Expected 400 for query ${JSON.stringify(query)}`,
            );
        }

        await assert.rejects(
            () =>
                orderQueryService.getScopedOrderDetail(
                    { id: new ObjectId().toString(), role: "ADMIN" },
                    "not-an-object-id",
                ),
            (err: { statusCode?: number }) => err.statusCode === 400,
        );
    });

    it("passes deterministic sort, status filter, and pagination skip/limit", async () => {
        const customerId = new ObjectId();
        let capturedFilter: Record<string, unknown> | undefined;
        let capturedSort: Record<string, unknown> | undefined;
        let capturedSkip: number | undefined;
        let capturedLimit: number | undefined;

        mock.method(orderCollection, "find", (filter: Record<string, unknown>) => {
            capturedFilter = filter;
            return {
                sort(sortSpec: Record<string, unknown>) {
                    capturedSort = sortSpec;
                    return this;
                },
                skip(value: number) {
                    capturedSkip = value;
                    return this;
                },
                limit(value: number) {
                    capturedLimit = value;
                    return this;
                },
                async toArray() {
                    return [];
                },
            };
        });
        mock.method(orderCollection, "countDocuments", async () => 0);

        await orderQueryService.listCustomerOrders(customerId.toString(), {
            page: 3,
            limit: 15,
            status: "PROCESSING",
        });

        assert.equal(capturedFilter?.orderStatus, "PROCESSING");
        assert.deepEqual(capturedSort, { createdAt: -1, _id: -1 });
        assert.equal(capturedSkip, 30);
        assert.equal(capturedLimit, 15);
    });

    it("blocks guest access with 401 on all S16.1 endpoints", async () => {
        const server = http.createServer(app);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address() as { port: number };
        const baseUrl = `http://127.0.0.1:${address.port}`;

        try {
            const paths = [
                "/api/v1/orders/me",
                `/api/v1/orders/${new ObjectId().toString()}`,
                "/api/v1/manager/orders",
            ];
            for (const path of paths) {
                const response = await fetch(`${baseUrl}${path}`, {
                    headers: { connection: "close" },
                });
                await response.body?.cancel();
                assert.equal(response.status, 401);
            }
        } finally {
            server.closeAllConnections();
            await new Promise<void>((resolve, reject) =>
                server.close((err) => (err ? reject(err) : resolve())),
            );
        }
    });

    it("applies scoped server-side search for customer and manager orders with # prefix and regex escaping", async () => {
        const customerId = new ObjectId();
        const storeId = new ObjectId();
        const matchedCustomer = new ObjectId();

        let customerFilter: Record<string, unknown> = {};
        mock.method(orderCollection, "find", (filter: Record<string, unknown>) => {
            customerFilter = filter;
            return mockCursor([]);
        });
        mock.method(orderCollection, "countDocuments", async () => 0);

        await orderQueryService.listCustomerOrders(customerId.toString(), {
            page: 1,
            limit: 10,
            status: "CONFIRMED",
            search: "  #GB-100.(1)+  ",
        });

        assert.equal((customerFilter.customerId as ObjectId).toString(), customerId.toString());
        assert.equal(customerFilter.orderStatus, "CONFIRMED");
        const custOr = customerFilter.$or as Array<Record<string, unknown>>;
        assert.equal((custOr[0]?.storeName as RegExp).source, "#GB-100\\.\\(1\\)\\+");
        assert.equal((custOr[1]?.orderNumber as RegExp).source, "GB-100\\.\\(1\\)\\+");

        mock.restoreAll();
        let managerFilter: Record<string, unknown> = {};
        mock.method(userCollection, "find", () => ({
            async toArray() {
                return [{ _id: matchedCustomer, name: "Alice" }];
            },
        }));
        mock.method(orderCollection, "find", (filter: Record<string, unknown>) => {
            managerFilter = filter;
            return mockCursor([]);
        });
        mock.method(orderCollection, "countDocuments", async () => 0);

        await orderQueryService.listManagerOrders(storeId, {
            page: 1,
            limit: 10,
            status: "PENDING",
            search: "Alice",
        });

        assert.equal((managerFilter.storeId as ObjectId).toString(), storeId.toString());
        assert.equal(managerFilter.orderStatus, "PENDING");
        const mgrOr = managerFilter.$or as Array<Record<string, unknown>>;
        assert.equal((mgrOr[0]?.["delivery.name"] as RegExp).source, "Alice");
        assert.equal((mgrOr[1]?.orderNumber as RegExp).source, "Alice");
        assert.deepEqual(mgrOr[2], { customerId: { $in: [matchedCustomer] } });

        mock.restoreAll();
        mock.method(orderCollection, "find", () => mockCursor([]));
        mock.method(orderCollection, "countDocuments", async () => 0);
        const makeRes = () => ({
            ...createMockRes(),
            locals: { user: { id: customerId.toString(), role: "CUSTOMER" }, assignedStoreId: storeId },
        });
        const okRes = makeRes();
        await OrderController.getMyOrders(
            { query: { search: `  ${"a".repeat(100)}  ` } } as never,
            okRes as never,
            ((err?: unknown) => { if (err) throw err; }) as never,
        );
        assert.equal(okRes.statusCode, 200);

        let err101: unknown;
        await OrderController.getMyOrders(
            { query: { search: "a".repeat(101) } } as never,
            makeRes() as never,
            ((err?: unknown) => { err101 = err; }) as never,
        );
        assert.equal((err101 as { statusCode?: number })?.statusCode, 400);

        let mgrErr101: unknown;
        await OrderController.getManagerOrders(
            { query: { search: "a".repeat(101) } } as never,
            makeRes() as never,
            ((err?: unknown) => { mgrErr101 = err; }) as never,
        );
        assert.equal((mgrErr101 as { statusCode?: number })?.statusCode, 400);
    });
});
