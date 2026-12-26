import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import Stripe from "stripe";
import { ObjectId } from "mongodb";

process.env.MONGODB_URI =
    process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/greenbasket_test";
process.env.BETTER_AUTH_SECRET =
    process.env.BETTER_AUTH_SECRET || "test-secret-key-for-unit-tests-only";
process.env.STRIPE_SECRET_KEY =
    process.env.STRIPE_SECRET_KEY || "sk_test_dummy_key_for_unit_tests";

const { client } = await import("../../config/db.ts");
const { getStripe } = await import("../../config/stripe.ts");
const { persistRefundStatus, reconcileOrExecuteOrderRefund } = await import(
    "../stripe/stripe-refund.service.ts"
);
const { paymentCollection } = await import("../payment/payment.model.ts");
const { productCollection } = await import("../product/product.model.ts");
const { orderCollection } = await import("./order.model.ts");
const { default: orderCancellationService } = await import(
    "./order-cancellation.service.ts"
);
const { default: orderQueryService } = await import("./order-query.service.ts");
type OrderRecord = import("./order.model.ts").OrderRecord;

function makePaidOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
    const id = overrides._id ?? new ObjectId();
    const customerId = overrides.customerId ?? new ObjectId();
    const storeId = overrides.storeId ?? new ObjectId();
    const now = new Date();

    return {
        _id: id,
        checkoutId: "chk_paid_1",
        orderNumber: "GB-2026-000501",
        idempotencyKey: "idem-paid-1",
        customerId,
        storeId,
        storeName: "Store A",
        items: [
            {
                productId: new ObjectId(),
                name: "Mangoes",
                imageUrl: "https://example.com/m.jpg",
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
        paymentStatus: "PAID",
        orderStatus: "CONFIRMED",
        stockState: "FINALIZED",
        stripeSessionId: "cs_test_paid_1",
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
        transactionId: "pi_test_paid_1",
        recordedAt: order.createdAt,
        updatedAt: order.updatedAt,
    };
}

function makeRefundPayment(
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
        status: "REFUND_PENDING" as const,
        amountMinor: order.totalMinor,
        currency: order.currency,
        transactionId: null as string | null,
        refundAttempt: 1,
        refundAttemptStartedAt: order.createdAt,
        failureReason: "",
        recordedAt: order.createdAt,
        updatedAt: order.updatedAt,
        ...overrides,
    };
}

describe("S16.5 Paid Stripe Cancellation & Allocated Refunds", () => {
    afterEach(() => {
        mock.restoreAll();
    });

    it("rejects wrong customer/store with 404 and rejects PROCESSING/DELIVERED with 409", async () => {
        mock.method(orderCollection, "findOne", async () => null);
        await assert.rejects(
            () =>
                orderCancellationService.cancelCustomerOrder(
                    new ObjectId().toString(),
                    new ObjectId().toString(),
                ),
            (err: { statusCode?: number }) => err.statusCode === 404,
        );

        for (const badStatus of ["PROCESSING", "DELIVERED"] as const) {
            mock.restoreAll();
            const customerId = new ObjectId();
            mock.method(orderCollection, "findOne", async () =>
                makePaidOrder({ customerId, orderStatus: badStatus }),
            );
            await assert.rejects(
                () =>
                    orderCancellationService.cancelCustomerOrder(
                        customerId.toString(),
                        new ObjectId().toString(),
                    ),
                (err: { statusCode?: number }) => err.statusCode === 409,
            );
        }
    });

    it("enforces manager assigned-store isolation and allows inactive store fulfillment", async () => {
        const assignedStoreId = new ObjectId();
        const wrongStoreId = new ObjectId();
        const order = makePaidOrder({ storeId: assignedStoreId });

        mock.method(orderCollection, "findOne", async (query: { storeId?: ObjectId }) =>
            !query.storeId || query.storeId.equals(assignedStoreId)
                ? order
                : null,
        );

        await assert.rejects(
            () =>
                orderCancellationService.cancelManagerOrder(
                    {
                        id: new ObjectId().toString(),
                        role: "MANAGER",
                        managerStatus: "ACTIVE",
                        assignedStoreId: wrongStoreId,
                    },
                    wrongStoreId,
                    order._id.toString(),
                ),
            (err: { statusCode?: number }) => err.statusCode === 404,
        );

        const chargePayment = makeChargePayment(order);
        const refundDoc = makeRefundPayment(order);
        const refundsProto = Object.getPrototypeOf(getStripe().refunds);
        mock.method(refundsProto, "list", async () => ({ data: [], has_more: false }));
        mock.method(refundsProto, "create", async () => ({
            id: "re_mgr_1",
            amount: 36000,
            currency: "bdt",
            payment_intent: "pi_test_paid_1",
            status: "succeeded",
            metadata: {
                orderId: order._id.toString(),
                checkoutId: order.checkoutId,
                refundAttempt: "1",
            },
        }));
        mock.method(client, "startSession", () => ({
            async withTransaction(fn: () => Promise<void>) {
                await fn();
            },
            async endSession() {},
        }));
        mock.method(orderCollection, "updateOne", async (_f: unknown, u: { $set: Partial<OrderRecord> }) => {
            Object.assign(order, u.$set);
            return { modifiedCount: 1 };
        });
        let inserted = false;
        mock.method(paymentCollection, "findOne", async (q: { type?: string }) => {
            if (q.type === "CHARGE") return chargePayment;
            return inserted ? refundDoc : null;
        });
        mock.method(paymentCollection, "insertOne", async () => {
            inserted = true;
            return { insertedId: refundDoc._id };
        });
        mock.method(paymentCollection, "updateOne", async (_f: unknown, u: { $set: Record<string, unknown> }) => {
            Object.assign(refundDoc, u.$set);
            return { modifiedCount: 1 };
        });
        mock.method(productCollection, "updateOne", async () => ({ modifiedCount: 1 }));
        mock.method(
            orderQueryService,
            "getScopedOrderDetail",
            async () =>
                ({
                    id: order._id.toString(),
                    orderStatus: order.orderStatus,
                    paymentStatus: order.paymentStatus,
                }) as never,
        );

        const detail = await orderCancellationService.cancelManagerOrder(
            {
                id: new ObjectId().toString(),
                role: "MANAGER",
                managerStatus: "ACTIVE",
                assignedStoreId,
            },
            assignedStoreId,
            order._id.toString(),
        );
        assert.equal(detail.orderStatus, "CANCELLED");
        assert.equal(detail.paymentStatus, "REFUNDED");
    });

    it("refunds allocated totalMinor with attempt-1 key, restores stock once, and preserves CHARGE", async () => {
        const order = makePaidOrder();
        const chargePayment = makeChargePayment(order);
        let refundDoc: Record<string, unknown> | null = null;

        const refundsProto = Object.getPrototypeOf(getStripe().refunds);
        let createParams: Record<string, unknown> | undefined;
        let createOpts: Record<string, unknown> | undefined;
        mock.method(refundsProto, "list", async () => ({ data: [], has_more: false }));
        mock.method(
            refundsProto,
            "create",
            async (params: Record<string, unknown>, opts: Record<string, unknown>) => {
                createParams = params;
                createOpts = opts;
                return {
                    id: "re_test_1",
                    amount: 36000,
                    currency: "bdt",
                    payment_intent: "pi_test_paid_1",
                    status: "succeeded",
                    metadata: {
                        orderId: order._id.toString(),
                        checkoutId: order.checkoutId,
                        refundAttempt: "1",
                    },
                };
            },
        );

        let restoredQty = 0;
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
        mock.method(paymentCollection, "findOne", async (query: { type?: string }) => {
            if (query.type === "CHARGE") return { ...chargePayment };
            if (query.type === "REFUND") return refundDoc;
            return null;
        });
        mock.method(paymentCollection, "insertOne", async (doc: Record<string, unknown>) => {
            refundDoc = { _id: new ObjectId(), ...doc };
            return { insertedId: refundDoc._id };
        });
        mock.method(paymentCollection, "updateOne", async (_f: unknown, u: { $set: Record<string, unknown> }) => {
            if (refundDoc) Object.assign(refundDoc, u.$set);
            return { modifiedCount: 1 };
        });
        mock.method(productCollection, "updateOne", async (_f: unknown, u: { $inc: { stock: number } }) => {
            restoredQty += u.$inc.stock;
            return { modifiedCount: 1 };
        });
        mock.method(
            orderQueryService,
            "getScopedOrderDetail",
            async () =>
                ({
                    id: order._id.toString(),
                    orderStatus: order.orderStatus,
                    paymentStatus: order.paymentStatus,
                    stockState: order.stockState,
                    paymentSummary: { status: chargePayment.status },
                    refundSummary: refundDoc
                        ? { status: refundDoc.status, amountMinor: refundDoc.amountMinor }
                        : null,
                }) as never,
        );

        const detail = await orderCancellationService.cancelCustomerOrder(
            order.customerId.toString(),
            order._id.toString(),
        );

        assert.equal(restoredQty, 2);
        assert.equal(createParams?.amount, 36000);
        assert.equal(createParams?.payment_intent, "pi_test_paid_1");
        assert.equal(createOpts?.idempotencyKey, `refund-${order._id.toString()}-1`);
        assert.equal(detail.orderStatus, "CANCELLED");
        assert.equal(detail.paymentStatus, "REFUNDED");
        assert.equal(detail.stockState, "RESTORED");
        assert.equal(detail.paymentSummary?.status, "PAID");
        assert.equal(detail.refundSummary?.status, "REFUNDED");
        assert.equal(detail.refundSummary?.amountMinor, 36000);
    });

    it("handles concurrent cancellation race without double stock restore or duplicate REFUND", async () => {
        const initialOrder = makePaidOrder();
        const racedOrder = makePaidOrder({
            _id: initialOrder._id,
            customerId: initialOrder.customerId,
            storeId: initialOrder.storeId,
            orderStatus: "CANCELLED",
            paymentStatus: "REFUND_PENDING",
            stockState: "RESTORED",
        });

        let findCount = 0;
        let stockRestored = false;
        let refundInserted = false;
        mock.method(orderCollection, "findOne", async () => {
            findCount += 1;
            return findCount === 1 ? initialOrder : racedOrder;
        });
        mock.method(client, "startSession", () => ({
            async withTransaction(fn: () => Promise<void>) {
                await fn();
            },
            async endSession() {},
        }));
        mock.method(orderCollection, "updateOne", async () => ({ modifiedCount: 0 }));
        mock.method(productCollection, "updateOne", async () => {
            stockRestored = true;
            return { modifiedCount: 1 };
        });
        mock.method(paymentCollection, "insertOne", async () => {
            refundInserted = true;
            return { insertedId: new ObjectId() };
        });
        mock.method(paymentCollection, "findOne", async () => null);
        mock.method(
            orderQueryService,
            "getScopedOrderDetail",
            async () =>
                ({
                    id: initialOrder._id.toString(),
                    orderStatus: "CANCELLED",
                    paymentStatus: "REFUND_PENDING",
                }) as never,
        );

        const detail = await orderCancellationService.cancelCustomerOrder(
            initialOrder.customerId.toString(),
            initialOrder._id.toString(),
        );

        assert.equal(stockRestored, false);
        assert.equal(refundInserted, false);
        assert.equal(detail.orderStatus, "CANCELLED");
    });

    it("rolls back atomic persistRefundStatus when orderUpdate fails and blocks stale attempts", async () => {
        const orderId = new ObjectId();
        const refundId = new ObjectId();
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
        mock.method(paymentCollection, "updateOne", async () => ({ modifiedCount: 1 }));
        mock.method(orderCollection, "updateOne", async () => ({ modifiedCount: 0 }));

        const ok1 = await persistRefundStatus(orderId, refundId, 1, "REFUNDED", "re_1", "");
        assert.equal(ok1, false);
        assert.equal(rolledBack, true);

        mock.restoreAll();
        rolledBack = false;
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
        mock.method(paymentCollection, "updateOne", async () => ({ modifiedCount: 0 }));
        const ok2 = await persistRefundStatus(orderId, refundId, 1, "REFUNDED", "re_1", "");
        assert.equal(ok2, false);
        assert.equal(rolledBack, true);
    });

    it("skips refunds.create when idempotency safety window (23h) has expired", async () => {
        const oldDate = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const order = makePaidOrder({
            orderStatus: "CANCELLED",
            paymentStatus: "REFUND_PENDING",
            stockState: "RESTORED",
            createdAt: oldDate,
            updatedAt: oldDate,
        });
        const chargePayment = makeChargePayment(order);
        const refundDoc = makeRefundPayment(order, { recordedAt: oldDate });

        const refundsProto = Object.getPrototypeOf(getStripe().refunds);
        let createCalled = false;
        mock.method(refundsProto, "list", async () => ({ data: [], has_more: false }));
        mock.method(refundsProto, "create", async () => {
            createCalled = true;
            return {} as never;
        });
        mock.method(orderCollection, "findOne", async () => order);
        mock.method(paymentCollection, "findOne", async (q: { type?: string }) =>
            q.type === "CHARGE" ? chargePayment : refundDoc,
        );

        await reconcileOrExecuteOrderRefund(order._id);
        assert.equal(createCalled, false);
    });

    it("ignores historical failed attempts on attempt 2 and reconciles current attempt or succeeded refund", async () => {
        const order = makePaidOrder({
            orderStatus: "CANCELLED",
            paymentStatus: "REFUND_PENDING",
            stockState: "RESTORED",
        });
        const chargePayment = makeChargePayment(order);
        const refundDoc = makeRefundPayment(order, { refundAttempt: 2 });

        const refundsProto = Object.getPrototypeOf(getStripe().refunds);
        let createCalled = false;
        mock.method(refundsProto, "list", async () => ({
            data: [
                {
                    id: "re_hist_fail_1",
                    amount: 36000,
                    currency: "bdt",
                    payment_intent: "pi_test_paid_1",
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
        mock.method(refundsProto, "create", async () => {
            createCalled = true;
            return {
                id: "re_attempt_2",
                amount: 36000,
                currency: "bdt",
                payment_intent: "pi_test_paid_1",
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

        await reconcileOrExecuteOrderRefund(order._id);
        assert.equal(createCalled, true);
        assert.equal(order.paymentStatus, "REFUNDED");
        assert.equal(refundDoc.status, "REFUNDED");
    });

    it("preserves REFUND_PENDING on ambiguous error and sets REFUND_FAILED only after recheck confirms absence", async () => {
        for (const isDefinitive of [false, true]) {
            mock.restoreAll();
            const order = makePaidOrder();
            const chargePayment = makeChargePayment(order);
            const refundDoc = makeRefundPayment(order);

            const refundsProto = Object.getPrototypeOf(getStripe().refunds);
            mock.method(refundsProto, "list", async () => ({ data: [], has_more: false }));
            mock.method(refundsProto, "create", async () => {
                if (isDefinitive) {
                    const err = new Stripe.errors.StripeInvalidRequestError({
                        message: "Amount too large",
                        type: "invalid_request_error",
                        code: "amount_too_large" as never,
                    });
                    Object.defineProperty(err, "statusCode", { value: 400 });
                    throw err;
                }
                const generic400 = new Stripe.errors.StripeInvalidRequestError({
                    message: "Generic 400 error",
                    type: "invalid_request_error",
                });
                Object.defineProperty(generic400, "statusCode", { value: 400 });
                throw generic400;
            });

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
            let inserted = false;
            mock.method(paymentCollection, "findOne", async (q: { type?: string }) => {
                if (q.type === "CHARGE") return chargePayment;
                return inserted ? refundDoc : null;
            });
            mock.method(paymentCollection, "insertOne", async () => {
                inserted = true;
                return { insertedId: refundDoc._id };
            });
            mock.method(paymentCollection, "updateOne", async (_f: unknown, u: { $set: Record<string, unknown> }) => {
                Object.assign(refundDoc, u.$set);
                return { modifiedCount: 1 };
            });
            mock.method(productCollection, "updateOne", async () => ({ modifiedCount: 1 }));
            mock.method(
                orderQueryService,
                "getScopedOrderDetail",
                async () =>
                    ({
                        id: order._id.toString(),
                        paymentStatus: order.paymentStatus,
                        refundSummary: { status: refundDoc.status },
                    }) as never,
            );

            const detail = await orderCancellationService.cancelCustomerOrder(
                order.customerId.toString(),
                order._id.toString(),
            );

            assert.equal(
                detail.paymentStatus,
                isDefinitive ? "REFUND_FAILED" : "REFUND_PENDING",
            );
            assert.equal(refundDoc.refundAttempt, 1);
        }
    });

    it("rejects future, missing attempt>1, or updatedAt-extended idempotency timestamps", async () => {
        const expiredDate = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const futureDate = new Date(Date.now() + 60 * 60 * 1000);

        for (const refundOverrides of [
            { refundAttemptStartedAt: futureDate },
            { refundAttempt: 2, refundAttemptStartedAt: undefined },
            { refundAttemptStartedAt: expiredDate, updatedAt: new Date() },
        ]) {
            mock.restoreAll();
            const order = makePaidOrder({
                orderStatus: "CANCELLED",
                paymentStatus: "REFUND_PENDING",
                stockState: "RESTORED",
            });
            const chargePayment = makeChargePayment(order);
            const refundDoc = makeRefundPayment(order, refundOverrides);

            const refundsProto = Object.getPrototypeOf(getStripe().refunds);
            let createCalled = false;
            mock.method(refundsProto, "list", async () => ({ data: [], has_more: false }));
            mock.method(refundsProto, "create", async () => {
                createCalled = true;
                return {} as never;
            });
            mock.method(orderCollection, "findOne", async () => order);
            mock.method(paymentCollection, "findOne", async (q: { type?: string }) =>
                q.type === "CHARGE" ? chargePayment : refundDoc,
            );

            await reconcileOrExecuteOrderRefund(order._id);
            assert.equal(createCalled, false);
        }
    });

    it("rejects malformed/future refundAttempt metadata and reconciles historical succeeded refund", async () => {
        const order = makePaidOrder({
            orderStatus: "CANCELLED",
            paymentStatus: "REFUND_PENDING",
            stockState: "RESTORED",
        });
        const chargePayment = makeChargePayment(order);
        const refundDoc = makeRefundPayment(order, { refundAttempt: 2 });

        const refundsProto = Object.getPrototypeOf(getStripe().refunds);
        let createCalled = false;
        mock.method(refundsProto, "list", async () => ({
            data: [
                {
                    id: "re_bad_meta",
                    amount: 36000,
                    currency: "bdt",
                    payment_intent: "pi_test_paid_1",
                    status: "succeeded",
                    metadata: {
                        orderId: order._id.toString(),
                        checkoutId: order.checkoutId,
                        refundAttempt: "99",
                    },
                },
            ],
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

        await reconcileOrExecuteOrderRefund(order._id);
        assert.equal(createCalled, false);
        assert.equal(order.paymentStatus, "REFUND_PENDING");

        mock.restoreAll();
        mock.method(refundsProto, "list", async () => ({
            data: [
                {
                    id: "re_hist_ok_1",
                    amount: 36000,
                    currency: "bdt",
                    payment_intent: "pi_test_paid_1",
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

        await reconcileOrExecuteOrderRefund(order._id);
        assert.equal(createCalled, false);
        assert.equal(order.paymentStatus, "REFUNDED");
        assert.equal(refundDoc.status, "REFUNDED");
    });

    it("blocks refund creation when simultaneous succeeded and active refunds exist", async () => {
        const order = makePaidOrder({
            orderStatus: "CANCELLED",
            paymentStatus: "REFUND_PENDING",
            stockState: "RESTORED",
        });
        const chargePayment = makeChargePayment(order);
        const refundDoc = makeRefundPayment(order);

        const refundsProto = Object.getPrototypeOf(getStripe().refunds);
        let createCalled = false;
        mock.method(refundsProto, "list", async () => ({
            data: [
                {
                    id: "re_ok_1",
                    amount: 36000,
                    currency: "bdt",
                    payment_intent: "pi_test_paid_1",
                    status: "succeeded",
                    metadata: {
                        orderId: order._id.toString(),
                        checkoutId: order.checkoutId,
                        refundAttempt: "1",
                    },
                },
                {
                    id: "re_pending_2",
                    amount: 36000,
                    currency: "bdt",
                    payment_intent: "pi_test_paid_1",
                    status: "pending",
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
        mock.method(orderCollection, "findOne", async () => order);
        mock.method(paymentCollection, "findOne", async (q: { type?: string }) =>
            q.type === "CHARGE" ? chargePayment : refundDoc,
        );

        await reconcileOrExecuteOrderRefund(order._id);
        assert.equal(createCalled, false);
        assert.equal(order.paymentStatus, "REFUND_PENDING");
    });
});
