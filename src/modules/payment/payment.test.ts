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
const { paymentCollection } = await import("./payment.model.ts");
const { userCollection } = await import("../user/user.model.ts");
const { default: paymentService } = await import("./payment.service.ts");
type Payment = import("./payment.model.ts").Payment;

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

function mockAuthRole(role: string | null) {
    if (!role) {
        mock.method(auth.api, "getSession", async () => null);
        return;
    }
    const userId = new ObjectId();
    mock.method(auth.api, "getSession", async () => ({
        user: { id: userId.toString() },
    }));
    mock.method(db, "collection", () => ({
        async findOne() {
            return { _id: userId, role, managerStatus: null, assignedStoreId: null };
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

describe("S19 Admin Transactions API", () => {
    after(async () => {
        await disconnectFromMongoDB();
    });

    afterEach(() => {
        mock.restoreAll();
    });

    beforeEach(() => {
        mock.method(client, "connect", async () => client);
    });

    it("enforces admin-only access (401 unauthenticated, 403 customer/manager, 200 admin)", async () => {
        mockAuthRole(null);
        assert.equal((await sendRequest("/api/v1/admin/transactions", "")).status, 401);

        for (const role of ["CUSTOMER", "MANAGER"]) {
            mock.restoreAll();
            mock.method(client, "connect", async () => client);
            mockAuthRole(role);
            assert.equal((await sendRequest("/api/v1/admin/transactions")).status, 403);
        }

        mock.restoreAll();
        mock.method(client, "connect", async () => client);
        mockAuthRole("ADMIN");
        mock.method(userCollection, "find", () => mockCursor([]));
        mock.method(paymentCollection, "find", () => mockCursor([]));
        mock.method(paymentCollection, "countDocuments", async () => 0);
        const res = await sendRequest("/api/v1/admin/transactions");
        assert.equal(res.status, 200);
        assert.deepEqual(res.body.data, []);
        assert.deepEqual(res.body.meta, { page: 1, limit: 10, total: 0, totalPages: 1 });
    });

    it("validates status, type, and pagination query parameters", async () => {
        mockAuthRole("ADMIN");
        assert.equal((await sendRequest("/api/v1/admin/transactions?status=UNPAID")).status, 400);
        assert.equal((await sendRequest("/api/v1/admin/transactions?type=OTHER")).status, 400);
        assert.equal((await sendRequest("/api/v1/admin/transactions?page=0")).status, 400);
        assert.equal((await sendRequest("/api/v1/admin/transactions?limit=abc")).status, 400);
        assert.equal(
            (
                await sendRequest(
                    "/api/v1/admin/transactions?page=9007199254740991&limit=50",
                )
            ).status,
            400,
        );
    });

    it("maps shared Stripe IDs, nullable COD IDs, PENDING status, and batch customer lookup", async () => {
        const customerA = new ObjectId();
        const customerB = new ObjectId();
        const order1 = new ObjectId();
        const order2 = new ObjectId();
        const order3 = new ObjectId();
        const store1 = new ObjectId();
        const store2 = new ObjectId();
        const now = new Date("2026-12-26T12:00:00.000Z");

        const records: Payment[] = [
            {
                _id: new ObjectId(),
                orderId: order1,
                checkoutId: "chk_shared",
                orderNumber: "GB-2026-0001",
                customerId: customerA,
                storeId: store1,
                provider: "STRIPE",
                type: "CHARGE",
                status: "PAID",
                amountMinor: 30000,
                currency: "BDT",
                transactionId: "pi_shared_123",
                recordedAt: now,
                updatedAt: now,
            },
            {
                _id: new ObjectId(),
                orderId: order2,
                checkoutId: "chk_shared",
                orderNumber: "GB-2026-0002",
                customerId: customerA,
                storeId: store2,
                provider: "STRIPE",
                type: "CHARGE",
                status: "PAID",
                amountMinor: 20000,
                currency: "BDT",
                transactionId: "pi_shared_123",
                recordedAt: now,
                updatedAt: now,
            },
            {
                _id: new ObjectId(),
                orderId: order3,
                checkoutId: "chk_cod_1",
                orderNumber: "GB-2026-0003",
                customerId: customerB,
                storeId: store2,
                provider: "COD",
                type: "CHARGE",
                status: "PENDING",
                amountMinor: 15000,
                currency: "BDT",
                transactionId: null,
                recordedAt: now,
                updatedAt: now,
            },
        ];

        let capturedFilter: Record<string, unknown> = {};
        let capturedSort: Record<string, number> = {};
        let userFindCalls = 0;

        mock.method(paymentCollection, "find", (filter: Record<string, unknown>) => {
            capturedFilter = filter;
            return {
                sort(spec: Record<string, number>) {
                    capturedSort = spec;
                    return this;
                },
                skip() {
                    return this;
                },
                limit() {
                    return this;
                },
                async toArray() {
                    return records;
                },
            };
        });
        mock.method(paymentCollection, "countDocuments", async () => 3);
        mock.method(userCollection, "find", () => {
            userFindCalls += 1;
            return mockCursor([
                { _id: customerA, name: "Alice" },
                { _id: customerB, name: "Bob" },
            ]);
        });

        const result = await paymentService.listAdminTransactions({
            page: 1,
            limit: 10,
        });

        assert.deepEqual(capturedFilter, {});
        assert.deepEqual(capturedSort, { recordedAt: -1, _id: -1 });
        assert.equal(userFindCalls, 1); // batch lookup, no N+1
        assert.equal(result.transactions.length, 3);
        assert.equal(result.transactions[0]?.transactionId, "pi_shared_123");
        assert.equal(result.transactions[1]?.transactionId, "pi_shared_123");
        assert.equal(result.transactions[0]?.amountMinor, 30000);
        assert.equal(result.transactions[1]?.amountMinor, 20000);
        assert.equal(result.transactions[2]?.transactionId, null);
        assert.equal(result.transactions[2]?.orderId, order3.toString());
        assert.equal(result.transactions[2]?.orderNumber, "GB-2026-0003");
        assert.equal(result.transactions[2]?.checkoutId, "chk_cod_1");
        assert.equal(result.transactions[2]?.status, "PENDING");
        assert.equal(result.transactions[0]?.customerName, "Alice");
        assert.equal(result.transactions[2]?.customerName, "Bob");
        assert.equal(result.transactions[0]?.orderId, order1.toString());
    });

    it("builds filters and pagination queries for status, type, page/limit, and empty results", async () => {
        const customerA = new ObjectId();
        const order1 = new ObjectId();
        const order2 = new ObjectId();
        const store1 = new ObjectId();
        const now = new Date("2026-12-26T12:00:00.000Z");

        const paidCharge: Payment = {
            _id: new ObjectId(),
            orderId: order1,
            checkoutId: "chk_1",
            orderNumber: "GB-2026-0001",
            customerId: customerA,
            storeId: store1,
            provider: "STRIPE",
            type: "CHARGE",
            status: "PAID",
            amountMinor: 30000,
            currency: "BDT",
            transactionId: "pi_1",
            recordedAt: now,
            updatedAt: now,
        };
        const pendingCharge: Payment = {
            ...paidCharge,
            _id: new ObjectId(),
            orderId: order2,
            checkoutId: "chk_2",
            orderNumber: "GB-2026-0002",
            provider: "COD",
            status: "PENDING",
            transactionId: null,
        };
        const refundRecord: Payment = {
            ...paidCharge,
            _id: new ObjectId(),
            type: "REFUND",
            status: "REFUND_FAILED",
            transactionId: null,
            refundAttempt: 1,
            failureReason: "Refund failed.",
        };

        const filterCases = [
            { status: "PENDING", type: "CHARGE", rows: [pendingCharge] },
            { status: "PAID", type: "CHARGE", rows: [paidCharge] },
            { type: "REFUND", rows: [refundRecord] },
            { status: "REFUND_FAILED", type: "REFUND", rows: [refundRecord] },
            { status: "REFUNDED", type: "REFUND", rows: [] as Payment[] },
        ] as const;

        for (const testCase of filterCases) {
            mock.restoreAll();
            let capturedFindFilter: Record<string, unknown> = {};
            let capturedCountFilter: Record<string, unknown> = {};
            let capturedSort: Record<string, number> = {};
            let capturedSkip = -1;
            let capturedLimit = -1;

            mock.method(paymentCollection, "find", (filter: Record<string, unknown>) => {
                capturedFindFilter = filter;
                return {
                    sort(spec: Record<string, number>) {
                        capturedSort = spec;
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
                        return [...testCase.rows];
                    },
                };
            });
            mock.method(paymentCollection, "countDocuments", async (filter: Record<string, unknown>) => {
                capturedCountFilter = filter;
                return testCase.rows.length;
            });
            mock.method(userCollection, "find", () => mockCursor([{ _id: customerA, name: "Alice" }]));

            const expectedFilter: Record<string, unknown> = { type: testCase.type };
            if ("status" in testCase) {
                expectedFilter.status = testCase.status;
            }

            const result = await paymentService.listAdminTransactions({
                page: 1,
                limit: 10,
                ...("status" in testCase ? { status: testCase.status } : {}),
                type: testCase.type,
            });

            assert.deepEqual(capturedFindFilter, expectedFilter);
            assert.deepEqual(capturedCountFilter, expectedFilter);
            assert.deepEqual(capturedSort, { recordedAt: -1, _id: -1 });
            assert.equal(capturedSkip, 0);
            assert.equal(capturedLimit, 10);
            assert.equal(result.transactions.length, testCase.rows.length);
            for (const tx of result.transactions) {
                assert.equal(tx.type, testCase.type);
                if ("status" in testCase) {
                    assert.equal(tx.status, testCase.status);
                }
            }
            assert.deepEqual(result.meta, {
                page: 1,
                limit: 10,
                total: testCase.rows.length,
                totalPages: 1,
            });
        }

        // Unfiltered page 2 with limit 2 and total 3 -> skip 2, limit 2, 1 matching row
        mock.restoreAll();
        let capturedSkip = -1;
        let capturedLimit = -1;
        mock.method(paymentCollection, "find", () => ({
            sort() {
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
                return [refundRecord];
            },
        }));
        mock.method(paymentCollection, "countDocuments", async () => 3);
        mock.method(userCollection, "find", () => mockCursor([{ _id: customerA, name: "Alice" }]));

        const page2Result = await paymentService.listAdminTransactions({
            page: 2,
            limit: 2,
        });

        assert.equal(capturedSkip, 2);
        assert.equal(capturedLimit, 2);
        assert.equal(page2Result.transactions.length, 1);
        assert.equal(page2Result.transactions[0]?.failureReason, "Refund failed.");
        assert.deepEqual(page2Result.meta, {
            page: 2,
            limit: 2,
            total: 3,
            totalPages: 2,
        });
    });

    it("applies server-side search by transaction ID, #orderNumber, and customer name with regex escaping", async () => {
        const matchedCustomer = new ObjectId();
        let capturedFindFilter: Record<string, unknown> = {};
        let capturedCountFilter: Record<string, unknown> = {};
        let capturedUserSearchRegex: RegExp | undefined;

        mock.method(userCollection, "find", (filter: Record<string, unknown>) => {
            capturedUserSearchRegex = filter.name as RegExp;
            return {
                async toArray() {
                    return [{ _id: matchedCustomer }];
                },
            };
        });
        mock.method(paymentCollection, "find", (filter: Record<string, unknown>) => {
            capturedFindFilter = filter;
            return mockCursor([]);
        });
        mock.method(paymentCollection, "countDocuments", async (filter: Record<string, unknown>) => {
            capturedCountFilter = filter;
            return 0;
        });

        await paymentService.listAdminTransactions({
            page: 1,
            limit: 10,
            status: "PAID",
            type: "CHARGE",
            search: "  #GB-2026.(test)+1  ",
        });

        assert.equal(capturedUserSearchRegex?.flags, "i");
        assert.equal(capturedUserSearchRegex?.source, "#GB-2026\\.\\(test\\)\\+1");
        assert.equal(capturedFindFilter.status, "PAID");
        assert.equal(capturedFindFilter.type, "CHARGE");
        assert.deepEqual(capturedFindFilter, capturedCountFilter);

        const orConditions = capturedFindFilter.$or as Array<Record<string, unknown>>;
        assert.equal(orConditions.length, 3);
        assert.equal((orConditions[1]?.orderNumber as RegExp).source, "GB-2026\\.\\(test\\)\\+1");
        assert.deepEqual(orConditions[2], { customerId: { $in: [matchedCustomer] } });

        mock.restoreAll();
        mock.method(client, "connect", async () => client);
        mockAuthRole("ADMIN");
        mock.method(userCollection, "find", () => mockCursor([]));
        mock.method(paymentCollection, "find", () => mockCursor([]));
        mock.method(paymentCollection, "countDocuments", async () => 0);
        assert.equal(
            (await sendRequest("/api/v1/admin/transactions?search=a&search=b")).status,
            400,
        );
        assert.equal(
            (await sendRequest(`/api/v1/admin/transactions?search=${"a".repeat(100)}`)).status,
            200,
        );
        assert.equal(
            (await sendRequest(`/api/v1/admin/transactions?search=${"a".repeat(101)}`)).status,
            400,
        );
    });
});
