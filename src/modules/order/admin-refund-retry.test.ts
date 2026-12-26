import assert from "node:assert/strict";
import http from "node:http";
import { after, afterEach, beforeEach, describe, it, mock } from "node:test";
import { ObjectId } from "mongodb";

process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/greenbasket_test";
process.env.MONGODB_DB_NAME = "greenbasket_test";
process.env.BETTER_AUTH_SECRET =
    process.env.BETTER_AUTH_SECRET || "test-secret-key-for-unit-tests-only";
process.env.STRIPE_SECRET_KEY = "sk_test_dummy_key_for_unit_tests";

const { default: app } = await import("../../app.ts");
const { client, disconnectFromMongoDB } = await import("../../config/db.ts");
const { getStripe } = await import("../../config/stripe.ts");
const { requireRole } = await import("../../middleware/auth.ts");
const { authorizeAndExecuteAdminRefundRetry } = await import(
    "../stripe/stripe-refund.service.ts"
);
const { paymentCollection } = await import("../payment/payment.model.ts");
const { productCollection } = await import("../product/product.model.ts");
const { OrderController } = await import("./order.controller.ts");
const { orderCollection } = await import("./order.model.ts");
type OrderRecord = import("./order.model.ts").OrderRecord;

function makeFailedRefundOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
    const id = overrides._id ?? new ObjectId();
    const customerId = overrides.customerId ?? new ObjectId();
    const storeId = overrides.storeId ?? new ObjectId();
    const now = new Date();

    return {
        _id: id,
        checkoutId: "chk_retry_1",
        orderNumber: "GB-2026-000601",
        idempotencyKey: "idem-retry-1",
        customerId,
        storeId,
        storeName: "Store A",
        items: [
            {
                productId: new ObjectId(),
                name: "Bananas",
                imageUrl: "https://example.com/b.jpg",
                unit: "1 kg",
                qty: 2,
                unitPriceMinor: 15000,
                discountPriceMinor: null,
                lineTotalMinor: 30000,
                cartItemAddedAt: now,
            },
        ],
        delivery: { name: "Alice", phone: "01700000000", address: "Dhaka" },
        subtotalMinor: 30000,
        discountMinor: 0,
        deliveryFeeMinor: 6000,
        totalMinor: 36000,
        currency: "BDT",
        paymentMethod: "STRIPE",
        paymentStatus: "REFUND_FAILED",
        orderStatus: "CANCELLED",
        stockState: "RESTORED",
        stripeSessionId: "cs_test_retry_1",
        stripeCreationState: "CREATED",
        createdAt: now,
        updatedAt: now,
        ...overrides,
    };
}

function makeChargePayment(order: OrderRecord) {
    return {
        _id: new ObjectId(),
        orderId: order._id,
        checkoutId: order.checkoutId,
        orderNumber: order.orderNumber,
        customerId: order.customerId,
        storeId: order.storeId,
        provider: "STRIPE" as const,
        type: "CHARGE" as const,
        status: "PAID" as const,
        amountMinor: order.totalMinor,
        currency: order.currency,
        transactionId: "pi_test_retry_1",
        recordedAt: order.createdAt,
        updatedAt: order.updatedAt,
    };
}

function makeFailedRefundPayment(
    order: OrderRecord,
    overrides: Record<string, unknown> = {},
) {
    return {
        _id: new ObjectId(),
        orderId: order._id,
        checkoutId: order.checkoutId,
        orderNumber: order.orderNumber,
        customerId: order.customerId,
        storeId: order.storeId,
        provider: "STRIPE" as const,
        type: "REFUND" as const,
        status: "REFUND_FAILED" as const,
        amountMinor: order.totalMinor,
        currency: order.currency,
        transactionId: null as string | null,
        refundAttempt: 1,
        refundAttemptStartedAt: order.createdAt,
        failureReason: "Rejected",
        recordedAt: order.createdAt,
        updatedAt: order.updatedAt,
        ...overrides,
    };
}

describe("S16.6 Admin Refund Retry & Remaining Safety Guards", () => {
    after(async () => {
        await disconnectFromMongoDB();
    });

    afterEach(() => {
        mock.restoreAll();
    });

    beforeEach(() => {
        mock.method(client, "connect", async () => client);
    });

    it("blocks guest with 401, non-admin with 403, and invalid orderId with 400", async () => {
        const server = http.createServer(app);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address() as { port: number };
        const baseUrl = `http://127.0.0.1:${address.port}`;

        try {
            const guestRes = await fetch(
                `${baseUrl}/api/v1/admin/orders/${new ObjectId().toString()}/refund/retry`,
                { method: "POST" },
            );
            assert.equal(guestRes.status, 401);
        } finally {
            await new Promise<void>((resolve, reject) =>
                server.close((err) => (err ? reject(err) : resolve())),
            );
        }

        const adminGuard = requireRole("ADMIN");
        for (const role of ["CUSTOMER", "MANAGER"]) {
            let statusCode = 200;
            adminGuard(
                {} as never,
                {
                    locals: { user: { role } },
                    status(code: number) {
                        statusCode = code;
                        return this;
                    },
                    json() {
                        return this;
                    },
                } as never,
                () => {},
            );
            assert.equal(statusCode, 403);
        }

        const nextErrors: unknown[] = [];
        await OrderController.retryAdminOrderRefund(
            { params: { id: "not-an-id" } } as never,
            { locals: { user: { id: new ObjectId().toString(), role: "ADMIN" } } } as never,
            (err) => nextErrors.push(err),
        );
        assert.equal((nextErrors[0] as { statusCode: number }).statusCode, 400);
    });

    it("rejects ineligible order statuses and invalid persisted refundAttempt with 409", async () => {
        mock.method(orderCollection, "findOne", async () => null);
        await assert.rejects(
            () => authorizeAndExecuteAdminRefundRetry(new ObjectId()),
            (err: { statusCode?: number }) => err.statusCode === 404,
        );

        for (const status of ["PAID", "REFUND_PENDING", "REFUNDED"] as const) {
            mock.restoreAll();
            mock.method(orderCollection, "findOne", async () =>
                makeFailedRefundOrder({ paymentStatus: status }),
            );
            await assert.rejects(
                () => authorizeAndExecuteAdminRefundRetry(new ObjectId()),
                (err: { statusCode?: number }) => err.statusCode === 409,
            );
        }

        mock.restoreAll();
        const order = makeFailedRefundOrder();
        mock.method(orderCollection, "findOne", async () => order);
        mock.method(paymentCollection, "findOne", async (q: { type?: string }) =>
            q.type === "CHARGE"
                ? makeChargePayment(order)
                : makeFailedRefundPayment(order, { refundAttempt: 0 }),
        );
        await assert.rejects(
            () => authorizeAndExecuteAdminRefundRetry(order._id),
            (err: { statusCode?: number }) => err.statusCode === 409,
        );
    });

    it("increments refundAttempt, sets fixed refundAttemptStartedAt, and executes attempt-2 refund without touching stock", async () => {
        const order = makeFailedRefundOrder();
        const chargePayment = makeChargePayment(order);
        const refundDoc = makeFailedRefundPayment(order, { refundAttempt: 1 });

        const refundsProto = Object.getPrototypeOf(getStripe().refunds);
        let createOpts: Record<string, unknown> | undefined;
        mock.method(refundsProto, "list", async () => ({
            data: [
                {
                    id: "re_fail_1",
                    amount: 36000,
                    currency: "bdt",
                    payment_intent: "pi_test_retry_1",
                    status: "failed",
                    metadata: {
                        orderId: order._id.toString(),
                        checkoutId: order.checkoutId,
                        refundAttempt: "1",
                    },
                },
            ],
            has_more: false,
        }));
        mock.method(
            refundsProto,
            "create",
            async (_p: unknown, opts: Record<string, unknown>) => {
                createOpts = opts;
                return {
                    id: "re_retry_2",
                    amount: 36000,
                    currency: "bdt",
                    payment_intent: "pi_test_retry_1",
                    status: "succeeded",
                    metadata: {
                        orderId: order._id.toString(),
                        checkoutId: order.checkoutId,
                        refundAttempt: "2",
                    },
                };
            },
        );

        let stockTouched = false;
        mock.method(client, "startSession", () => ({
            async withTransaction(fn: () => Promise<void>) {
                await fn();
            },
            async endSession() {},
        }));
        mock.method(orderCollection, "findOne", async () => ({ ...order }));
        mock.method(orderCollection, "updateOne", async (_f: unknown, u: { $set: Partial<OrderRecord> }) => {
            Object.assign(order, u.$set);
            return { modifiedCount: 1 };
        });
        mock.method(paymentCollection, "findOne", async (q: { type?: string }) =>
            q.type === "CHARGE" ? chargePayment : refundDoc,
        );
        mock.method(paymentCollection, "updateOne", async (_f: unknown, u: { $set: Record<string, unknown> }) => {
            Object.assign(refundDoc, u.$set);
            return { modifiedCount: 1 };
        });
        mock.method(productCollection, "updateOne", async () => {
            stockTouched = true;
            return { modifiedCount: 1 };
        });

        const result = await authorizeAndExecuteAdminRefundRetry(order._id);

        assert.equal(result.reconciledExisting, false);
        assert.equal(createOpts?.idempotencyKey, `refund-${order._id.toString()}-2`);
        assert.equal(refundDoc.refundAttempt, 2);
        assert.ok(refundDoc.refundAttemptStartedAt instanceof Date);
        assert.equal(refundDoc.status, "REFUNDED");
        assert.equal(order.paymentStatus, "REFUNDED");
        assert.equal(stockTouched, false);
    });

    it("prevents concurrent retries and rolls back atomically on orderUpdate failure", async () => {
        const order = makeFailedRefundOrder();
        const chargePayment = makeChargePayment(order);
        const refundDoc = makeFailedRefundPayment(order);

        const refundsProto = Object.getPrototypeOf(getStripe().refunds);
        let createCalled = false;
        mock.method(refundsProto, "list", async () => ({ data: [], has_more: false }));
        mock.method(refundsProto, "create", async () => {
            createCalled = true;
            return {} as never;
        });

        let rolledBack = false;
        mock.method(client, "startSession", () => ({
            async withTransaction(fn: () => Promise<void>) {
                try {
                    await fn();
                } catch (err) {
                    rolledBack = true;
                    throw err;
                }
            },
            async endSession() {},
        }));
        mock.method(orderCollection, "findOne", async () => order);
        mock.method(paymentCollection, "findOne", async (q: { type?: string }) =>
            q.type === "CHARGE" ? chargePayment : refundDoc,
        );
        mock.method(paymentCollection, "updateOne", async () => ({ modifiedCount: 1 }));
        mock.method(orderCollection, "updateOne", async () => ({ modifiedCount: 0 }));

        await assert.rejects(
            () => authorizeAndExecuteAdminRefundRetry(order._id),
            (err: { statusCode?: number }) => err.statusCode === 409,
        );
        assert.equal(rolledBack, true);
        assert.equal(createCalled, false);
    });

    it("reconciles existing succeeded Stripe refund without incrementing attempt", async () => {
        const order = makeFailedRefundOrder();
        const chargePayment = makeChargePayment(order);
        const refundDoc = makeFailedRefundPayment(order, { refundAttempt: 1 });

        const refundsProto = Object.getPrototypeOf(getStripe().refunds);
        let createCalled = false;
        mock.method(refundsProto, "list", async () => ({
            data: [
                {
                    id: "re_already_done",
                    amount: 36000,
                    currency: "bdt",
                    payment_intent: "pi_test_retry_1",
                    status: "succeeded",
                    metadata: {
                        orderId: order._id.toString(),
                        checkoutId: order.checkoutId,
                        refundAttempt: "1",
                    },
                },
            ],
            has_more: false,
        }));
        mock.method(refundsProto, "create", async () => {
            createCalled = true;
            return {} as never;
        });
        mock.method(client, "startSession", () => ({
            async withTransaction(fn: () => Promise<void>) {
                await fn();
            },
            async endSession() {},
        }));
        mock.method(orderCollection, "findOne", async () => order);
        mock.method(orderCollection, "updateOne", async (_f: unknown, u: { $set: Partial<OrderRecord> }) => {
            Object.assign(order, u.$set);
            return { modifiedCount: 1 };
        });
        mock.method(paymentCollection, "findOne", async (q: { type?: string }) =>
            q.type === "CHARGE" ? chargePayment : refundDoc,
        );
        mock.method(paymentCollection, "updateOne", async (_f: unknown, u: { $set: Record<string, unknown> }) => {
            Object.assign(refundDoc, u.$set);
            return { modifiedCount: 1 };
        });

        const result = await authorizeAndExecuteAdminRefundRetry(order._id);
        assert.equal(result.reconciledExisting, true);
        assert.equal(createCalled, false);
        assert.equal(refundDoc.refundAttempt, 1);
        assert.equal(order.paymentStatus, "REFUNDED");
    });

    it("blocks retry with 503 on unknown refund status or unverified stored transactionId", async () => {
        const order = makeFailedRefundOrder();
        const chargePayment = makeChargePayment(order);

        for (const scenario of ["unknown_status", "missing_stored_id"] as const) {
            mock.restoreAll();
            const refundDoc = makeFailedRefundPayment(order, {
                transactionId: scenario === "missing_stored_id" ? "re_missing_99" : null,
            });
            const refundsProto = Object.getPrototypeOf(getStripe().refunds);
            let createCalled = false;
            mock.method(refundsProto, "list", async () => ({
                data:
                    scenario === "unknown_status"
                        ? [
                              {
                                  id: "re_weird",
                                  amount: 36000,
                                  currency: "bdt",
                                  payment_intent: "pi_test_retry_1",
                                  status: "mystery_state",
                                  metadata: {
                                      orderId: order._id.toString(),
                                      checkoutId: order.checkoutId,
                                      refundAttempt: "1",
                                  },
                              },
                          ]
                        : [],
                has_more: false,
            }));
            mock.method(refundsProto, "create", async () => {
                createCalled = true;
                return {} as never;
            });
            mock.method(orderCollection, "findOne", async () => order);
            mock.method(paymentCollection, "findOne", async (q: { type?: string }) =>
                q.type === "CHARGE" ? chargePayment : refundDoc,
            );

            await assert.rejects(
                () => authorizeAndExecuteAdminRefundRetry(order._id),
                (err: { statusCode?: number }) => err.statusCode === 503,
            );
            assert.equal(createCalled, false);
            assert.equal(refundDoc.refundAttempt, 1);
        }
    });

    it("authorizes only one attempt on concurrent admin retries without duplicate refund", async () => {
        const order = makeFailedRefundOrder();
        const chargePayment = makeChargePayment(order);
        const refundDoc = makeFailedRefundPayment(order, { refundAttempt: 1 });

        const refundsProto = Object.getPrototypeOf(getStripe().refunds);
        let createCount = 0;
        mock.method(refundsProto, "list", async () => ({ data: [], has_more: false }));
        mock.method(refundsProto, "create", async () => {
            createCount += 1;
            return {
                id: "re_concurrent_2",
                amount: 36000,
                currency: "bdt",
                payment_intent: "pi_test_retry_1",
                status: "succeeded",
                metadata: {
                    orderId: order._id.toString(),
                    checkoutId: order.checkoutId,
                    refundAttempt: "2",
                },
            };
        });

        mock.method(client, "startSession", () => ({
            async withTransaction(fn: () => Promise<void>) {
                await fn();
            },
            async endSession() {},
        }));
        mock.method(orderCollection, "findOne", async () => ({ ...order }));
        mock.method(orderCollection, "updateOne", async (filter: { paymentStatus?: unknown }, u: { $set: Partial<OrderRecord> }) => {
            const allowed = Array.isArray((filter.paymentStatus as { $in?: string[] })?.$in)
                ? (filter.paymentStatus as { $in: string[] }).$in.includes(order.paymentStatus)
                : order.paymentStatus === filter.paymentStatus;
            if (!allowed) return { modifiedCount: 0 };
            Object.assign(order, u.$set);
            return { modifiedCount: 1 };
        });
        mock.method(paymentCollection, "findOne", async (q: { type?: string }) =>
            q.type === "CHARGE" ? chargePayment : { ...refundDoc },
        );
        mock.method(paymentCollection, "updateOne", async (filter: { status?: unknown; refundAttempt?: number }, u: { $set: Record<string, unknown> }) => {
            const statusAllowed = Array.isArray((filter.status as { $in?: string[] })?.$in)
                ? (filter.status as { $in: string[] }).$in.includes(refundDoc.status)
                : refundDoc.status === filter.status;
            if (!statusAllowed || refundDoc.refundAttempt !== filter.refundAttempt) {
                return { modifiedCount: 0 };
            }
            Object.assign(refundDoc, u.$set);
            return { modifiedCount: 1 };
        });

        const results = await Promise.allSettled([
            authorizeAndExecuteAdminRefundRetry(order._id),
            authorizeAndExecuteAdminRefundRetry(order._id),
        ]);

        const fulfilled = results.filter((r) => r.status === "fulfilled");
        const rejected = results.filter((r) => r.status === "rejected");
        assert.equal(fulfilled.length, 1);
        assert.equal(rejected.length, 1);
        assert.equal(
            (rejected[0].reason as { statusCode?: number }).statusCode,
            409,
        );
        assert.equal(createCount, 1);
        assert.equal(refundDoc.refundAttempt, 2);
        assert.equal(refundDoc.status, "REFUNDED");
    });

    it("preserves REFUND_PENDING and attempt when newly created Stripe refund has unknown status", async () => {
        const order = makeFailedRefundOrder();
        const chargePayment = makeChargePayment(order);
        const refundDoc = makeFailedRefundPayment(order, { refundAttempt: 1 });

        const refundsProto = Object.getPrototypeOf(getStripe().refunds);
        mock.method(refundsProto, "list", async () => ({ data: [], has_more: false }));
        mock.method(refundsProto, "create", async () => ({
            id: "re_unknown_2",
            amount: 36000,
            currency: "bdt",
            payment_intent: "pi_test_retry_1",
            status: "unexpected_provider_state",
            metadata: {
                orderId: order._id.toString(),
                checkoutId: order.checkoutId,
                refundAttempt: "2",
            },
        }));
        mock.method(client, "startSession", () => ({
            async withTransaction(fn: () => Promise<void>) {
                await fn();
            },
            async endSession() {},
        }));
        mock.method(orderCollection, "findOne", async () => ({ ...order }));
        mock.method(orderCollection, "updateOne", async (_f: unknown, u: { $set: Partial<OrderRecord> }) => {
            Object.assign(order, u.$set);
            return { modifiedCount: 1 };
        });
        mock.method(paymentCollection, "findOne", async (q: { type?: string }) =>
            q.type === "CHARGE" ? chargePayment : { ...refundDoc },
        );
        mock.method(paymentCollection, "updateOne", async (_f: unknown, u: { $set: Record<string, unknown> }) => {
            Object.assign(refundDoc, u.$set);
            return { modifiedCount: 1 };
        });

        await authorizeAndExecuteAdminRefundRetry(order._id);
        assert.equal(refundDoc.refundAttempt, 2);
        assert.equal(refundDoc.status, "REFUND_PENDING");
        assert.equal(order.paymentStatus, "REFUND_PENDING");
    });
});
