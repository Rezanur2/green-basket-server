import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { ObjectId } from "mongodb";

process.env.MONGODB_URI =
    process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/greenbasket_test";
process.env.BETTER_AUTH_SECRET =
    process.env.BETTER_AUTH_SECRET || "test-secret-key-for-unit-tests-only";
process.env.STRIPE_SECRET_KEY =
    process.env.STRIPE_SECRET_KEY || "sk_test_dummy_key_for_unit_tests";

const { client } = await import("../../config/db.ts");
const { getStripe } = await import("../../config/stripe.ts");
const { paymentCollection } = await import("../payment/payment.model.ts");
const { productCollection } = await import("../product/product.model.ts");
const { orderCollection } = await import("./order.model.ts");
const { default: orderCancellationService } = await import(
    "./order-cancellation.service.ts"
);
const { default: orderQueryService } = await import("./order-query.service.ts");
const { default: orderService } = await import("./order.service.ts");
type OrderRecord = import("./order.model.ts").OrderRecord;

function makeStripeOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
    const id = overrides._id ?? new ObjectId();
    const customerId = overrides.customerId ?? new ObjectId();
    const storeId = overrides.storeId ?? new ObjectId();
    const now = new Date("2026-12-26T08:00:00.000Z");

    return {
        _id: id,
        checkoutId: "chk_stripe_grp_1",
        orderNumber: "GB-2026-000401",
        idempotencyKey: "idem-stripe-1",
        customerId,
        storeId,
        storeName: "Store One",
        items: [
            {
                productId: new ObjectId(),
                name: "Apples",
                imageUrl: "https://example.com/a.jpg",
                unit: "1 kg",
                qty: 2,
                unitPriceMinor: 10000,
                discountPriceMinor: null,
                lineTotalMinor: 20000,
                cartItemAddedAt: now,
            },
        ],
        delivery: { name: "Alice", phone: "01700000000", address: "Dhaka" },
        subtotalMinor: 20000,
        discountMinor: 0,
        deliveryFeeMinor: 6000,
        totalMinor: 26000,
        currency: "BDT",
        paymentMethod: "STRIPE",
        paymentStatus: "UNPAID",
        orderStatus: "PENDING",
        stockState: "RESERVED",
        stripeSessionId: "cs_test_open_123",
        stripeCreationState: "CREATED",
        createdAt: now,
        updatedAt: now,
        ...overrides,
    };
}

function mockFindSortArray<T>(rows: T[]) {
    return {
        sort() {
            return {
                async toArray() {
                    return rows;
                },
            };
        },
    };
}

describe("S16.4 Unpaid Stripe Checkout Group Cancellation", () => {
    afterEach(() => {
        mock.restoreAll();
    });

    it("rejects wrong customer with 404 and rejects manager with 409", async () => {
        mock.method(orderCollection, "findOne", async () => null);
        await assert.rejects(
            () =>
                orderCancellationService.cancelCustomerOrder(
                    new ObjectId().toString(),
                    new ObjectId().toString(),
                ),
            (err: { statusCode?: number }) => err.statusCode === 404,
        );

        mock.restoreAll();
        const storeId = new ObjectId();
        mock.method(orderCollection, "findOne", async () =>
            makeStripeOrder({ storeId }),
        );
        await assert.rejects(
            () =>
                orderCancellationService.cancelManagerOrder(
                    {
                        id: new ObjectId().toString(),
                        role: "MANAGER",
                        managerStatus: "ACTIVE",
                        assignedStoreId: storeId,
                    },
                    storeId,
                    new ObjectId().toString(),
                ),
            (err: { statusCode?: number }) => err.statusCode === 409,
        );
    });

    it("expires open Stripe session and cancels multi-store group atomically", async () => {
        const customerId = new ObjectId();
        const store1 = new ObjectId();
        const store2 = new ObjectId();
        const order1 = makeStripeOrder({ customerId, storeId: store1, orderNumber: "GB-1" });
        const order2 = makeStripeOrder({
            customerId,
            storeId: store2,
            orderNumber: "GB-2",
            totalMinor: 16000,
        });
        const orders = [order1, order2];

        const sessionsProto = Object.getPrototypeOf(getStripe().checkout.sessions);
        let expiredCalled = false;
        mock.method(sessionsProto, "retrieve", async () => ({
            id: "cs_test_open_123",
            mode: "payment",
            livemode: false,
            status: "open",
            payment_status: "unpaid",
            url: "https://checkout.stripe.com/c/pay/cs_test_open_123",
            currency: "bdt",
            amount_total: 42000,
            metadata: { checkoutId: "chk_stripe_grp_1", customerId: customerId.toString() },
        }));
        mock.method(sessionsProto, "expire", async () => {
            expiredCalled = true;
            return {
                id: "cs_test_open_123",
                mode: "payment",
                livemode: false,
                status: "expired",
                payment_status: "unpaid",
                currency: "bdt",
                amount_total: 42000,
                metadata: { checkoutId: "chk_stripe_grp_1", customerId: customerId.toString() },
            };
        });

        let restoredUnits = 0;
        mock.method(orderCollection, "findOne", async () => order1);
        mock.method(orderCollection, "find", () => mockFindSortArray(orders));
        mock.method(client, "startSession", () => ({
            async withTransaction(fn: () => Promise<void>) {
                await fn();
            },
            async endSession() {},
        }));
        mock.method(orderCollection, "updateMany", async (_f: unknown, u: { $set: Partial<OrderRecord> }) => {
            for (const o of orders) Object.assign(o, u.$set);
            return { modifiedCount: 2 };
        });
        mock.method(paymentCollection, "find", () => ({
            async toArray() {
                return [
                    {
                        _id: new ObjectId(),
                        orderId: order1._id,
                        storeId: store1,
                        status: "PENDING",
                        amountMinor: 26000,
                        currency: "BDT",
                    },
                    {
                        _id: new ObjectId(),
                        orderId: order2._id,
                        storeId: store2,
                        status: "PENDING",
                        amountMinor: 16000,
                        currency: "BDT",
                    },
                ];
            },
        }));
        mock.method(paymentCollection, "updateMany", async () => ({ modifiedCount: 2 }));
        mock.method(productCollection, "updateOne", async (_f: unknown, u: { $inc: { stock: number } }) => {
            restoredUnits += u.$inc.stock;
            return { modifiedCount: 1 };
        });
        mock.method(
            orderQueryService,
            "getScopedOrderDetail",
            async () =>
                ({
                    id: order1._id.toString(),
                    orderStatus: order1.orderStatus,
                    paymentStatus: order1.paymentStatus,
                    stockState: order1.stockState,
                }) as never,
        );

        const detail = await orderCancellationService.cancelCustomerOrder(
            customerId.toString(),
            order1._id.toString(),
        );

        assert.equal(expiredCalled, true);
        assert.equal(restoredUnits, 4);
        assert.equal(detail.orderStatus, "CANCELLED");
        assert.equal(detail.paymentStatus, "CANCELLED");
        assert.equal(detail.stockState, "RESTORED");
    });

    it("reconciles already-paid session first and returns 409", async () => {
        const customerId = new ObjectId();
        const order = makeStripeOrder({ customerId });

        const sessionsProto = Object.getPrototypeOf(getStripe().checkout.sessions);
        mock.method(sessionsProto, "retrieve", async () => ({
            id: "cs_test_open_123",
            mode: "payment",
            livemode: false,
            status: "complete",
            payment_status: "paid",
            payment_intent: "pi_test_123",
            currency: "bdt",
            amount_total: 26000,
            metadata: { checkoutId: "chk_stripe_grp_1", customerId: customerId.toString() },
        }));

        let fulfilledCalled = false;
        mock.method(orderCollection, "findOne", async () => order);
        mock.method(orderCollection, "find", () => mockFindSortArray([order]));
        mock.method(orderService, "fulfillStripeCheckoutGroup", async () => {
            fulfilledCalled = true;
            return { orders: [order] };
        });

        await assert.rejects(
            () =>
                orderCancellationService.cancelCustomerOrder(
                    customerId.toString(),
                    order._id.toString(),
                ),
            (err: { statusCode?: number }) => err.statusCode === 409,
        );
        assert.equal(fulfilledCalled, true);
    });

    it("preserves reservations on ambiguous Stripe error with 503", async () => {
        const customerId = new ObjectId();
        const order = makeStripeOrder({ customerId });

        const sessionsProto = Object.getPrototypeOf(getStripe().checkout.sessions);
        mock.method(sessionsProto, "retrieve", async () => {
            throw new Error("Stripe network timeout");
        });
        mock.method(orderCollection, "findOne", async () => order);
        mock.method(orderCollection, "find", () => mockFindSortArray([order]));

        let updateCalled = false;
        mock.method(orderCollection, "updateMany", async () => {
            updateCalled = true;
            return { modifiedCount: 1 };
        });

        await assert.rejects(
            () =>
                orderCancellationService.cancelCustomerOrder(
                    customerId.toString(),
                    order._id.toString(),
                ),
            (err: { statusCode?: number }) => err.statusCode === 503,
        );
        assert.equal(updateCalled, false);
    });

    it("is idempotent on repeat cancellation of cancelled Stripe group", async () => {
        const customerId = new ObjectId();
        const order = makeStripeOrder({
            customerId,
            orderStatus: "CANCELLED",
            paymentStatus: "CANCELLED",
            stockState: "RESTORED",
        });

        mock.method(orderCollection, "findOne", async () => order);
        mock.method(orderCollection, "find", () => mockFindSortArray([order]));
        mock.method(
            orderQueryService,
            "getScopedOrderDetail",
            async () =>
                ({
                    id: order._id.toString(),
                    orderStatus: "CANCELLED",
                    paymentStatus: "CANCELLED",
                    stockState: "RESTORED",
                }) as never,
        );

        const detail = await orderCancellationService.cancelCustomerOrder(
            customerId.toString(),
            order._id.toString(),
        );
        assert.equal(detail.orderStatus, "CANCELLED");
        assert.equal(detail.paymentStatus, "CANCELLED");
    });

    it("aborts with 409 and skips stock restore on concurrent webhook fulfillment race", async () => {
        const customerId = new ObjectId();
        const unpaidOrder = makeStripeOrder({ customerId });
        const paidOrder = makeStripeOrder({
            _id: unpaidOrder._id,
            customerId,
            paymentStatus: "PAID",
            stockState: "FINALIZED",
        });

        const sessionsProto = Object.getPrototypeOf(getStripe().checkout.sessions);
        mock.method(sessionsProto, "retrieve", async () => ({
            id: "cs_test_open_123",
            mode: "payment",
            livemode: false,
            status: "expired",
            payment_status: "unpaid",
            currency: "bdt",
            amount_total: 26000,
            metadata: { checkoutId: "chk_stripe_grp_1", customerId: customerId.toString() },
        }));

        let findCall = 0;
        mock.method(orderCollection, "findOne", async () => unpaidOrder);
        mock.method(orderCollection, "find", () => {
            findCall += 1;
            return mockFindSortArray(findCall === 1 ? [unpaidOrder] : [paidOrder]);
        });
        mock.method(client, "startSession", () => ({
            async withTransaction(fn: () => Promise<void>) {
                await fn();
            },
            async endSession() {},
        }));

        let stockRestored = false;
        mock.method(productCollection, "updateOne", async () => {
            stockRestored = true;
            return { modifiedCount: 1 };
        });

        await assert.rejects(
            () =>
                orderCancellationService.cancelCustomerOrder(
                    customerId.toString(),
                    unpaidOrder._id.toString(),
                ),
            (err: { statusCode?: number }) => err.statusCode === 409,
        );
        assert.equal(stockRestored, false);
    });

    it("rejects uncertain payment status on expired session with 503 and preserves reservations", async () => {
        const customerId = new ObjectId();
        const order = makeStripeOrder({ customerId });

        const sessionsProto = Object.getPrototypeOf(getStripe().checkout.sessions);
        mock.method(sessionsProto, "retrieve", async () => ({
            id: "cs_test_open_123",
            mode: "payment",
            livemode: false,
            status: "expired",
            payment_status: "no_payment_required",
            currency: "bdt",
            amount_total: 26000,
            metadata: { checkoutId: "chk_stripe_grp_1", customerId: customerId.toString() },
        }));

        mock.method(orderCollection, "findOne", async () => order);
        mock.method(orderCollection, "find", () => mockFindSortArray([order]));

        let updateCalled = false;
        mock.method(orderCollection, "updateMany", async () => {
            updateCalled = true;
            return { modifiedCount: 1 };
        });

        await assert.rejects(
            () =>
                orderCancellationService.cancelCustomerOrder(
                    customerId.toString(),
                    order._id.toString(),
                ),
            (err: { statusCode?: number }) => err.statusCode === 503,
        );
        assert.equal(updateCalled, false);
    });

    it("marks CANCELLED without double stock restore if expiry webhook races after customer expire", async () => {
        const customerId = new ObjectId();
        const openOrder = makeStripeOrder({ customerId });
        const webhookExpiredOrder = makeStripeOrder({
            _id: openOrder._id,
            customerId,
            orderStatus: "CANCELLED",
            paymentStatus: "FAILED",
            stockState: "RESTORED",
        });

        const sessionsProto = Object.getPrototypeOf(getStripe().checkout.sessions);
        mock.method(sessionsProto, "retrieve", async () => ({
            id: "cs_test_open_123",
            mode: "payment",
            livemode: false,
            status: "open",
            payment_status: "unpaid",
            url: "https://checkout.stripe.com/c/pay/cs_test_open_123",
            currency: "bdt",
            amount_total: 26000,
            metadata: { checkoutId: "chk_stripe_grp_1", customerId: customerId.toString() },
        }));
        mock.method(sessionsProto, "expire", async () => ({
            id: "cs_test_open_123",
            mode: "payment",
            livemode: false,
            status: "expired",
            payment_status: "unpaid",
            currency: "bdt",
            amount_total: 26000,
            metadata: { checkoutId: "chk_stripe_grp_1", customerId: customerId.toString() },
        }));

        let findCall = 0;
        mock.method(orderCollection, "findOne", async () => openOrder);
        mock.method(orderCollection, "find", () => {
            findCall += 1;
            return mockFindSortArray(findCall === 1 ? [openOrder] : [webhookExpiredOrder]);
        });
        mock.method(client, "startSession", () => ({
            async withTransaction(fn: () => Promise<void>) {
                await fn();
            },
            async endSession() {},
        }));

        let orderUpdatedToCancelled = false;
        let paymentUpdatedToCancelled = false;
        let stockRestored = false;
        mock.method(orderCollection, "updateMany", async (_f: unknown, u: { $set: Partial<OrderRecord> }) => {
            if (u.$set.paymentStatus === "CANCELLED") {
                orderUpdatedToCancelled = true;
                webhookExpiredOrder.paymentStatus = "CANCELLED";
            }
            return { modifiedCount: 1 };
        });
        mock.method(paymentCollection, "updateMany", async (_f: unknown, u: { $set: { status?: string } }) => {
            if (u.$set.status === "CANCELLED") {
                paymentUpdatedToCancelled = true;
            }
            return { modifiedCount: 1 };
        });
        mock.method(productCollection, "updateOne", async () => {
            stockRestored = true;
            return { modifiedCount: 1 };
        });
        mock.method(
            orderQueryService,
            "getScopedOrderDetail",
            async () =>
                ({
                    id: openOrder._id.toString(),
                    orderStatus: "CANCELLED",
                    paymentStatus: webhookExpiredOrder.paymentStatus,
                    stockState: "RESTORED",
                }) as never,
        );

        const detail = await orderCancellationService.cancelCustomerOrder(
            customerId.toString(),
            openOrder._id.toString(),
        );

        assert.equal(orderUpdatedToCancelled, true);
        assert.equal(paymentUpdatedToCancelled, true);
        assert.equal(stockRestored, false);
        assert.equal(detail.paymentStatus, "CANCELLED");
    });

    it("rolls back with 409 on inconsistent paymentUpdate count during expiry webhook race", async () => {
        const customerId = new ObjectId();
        const openOrder = makeStripeOrder({ customerId });
        const webhookExpiredOrder = makeStripeOrder({
            _id: openOrder._id,
            customerId,
            orderStatus: "CANCELLED",
            paymentStatus: "FAILED",
            stockState: "RESTORED",
        });

        const sessionsProto = Object.getPrototypeOf(getStripe().checkout.sessions);
        mock.method(sessionsProto, "retrieve", async () => ({
            id: "cs_test_open_123",
            mode: "payment",
            livemode: false,
            status: "open",
            payment_status: "unpaid",
            url: "https://checkout.stripe.com/c/pay/cs_test_open_123",
            currency: "bdt",
            amount_total: 26000,
            metadata: { checkoutId: "chk_stripe_grp_1", customerId: customerId.toString() },
        }));
        mock.method(sessionsProto, "expire", async () => ({
            id: "cs_test_open_123",
            mode: "payment",
            livemode: false,
            status: "expired",
            payment_status: "unpaid",
            currency: "bdt",
            amount_total: 26000,
            metadata: { checkoutId: "chk_stripe_grp_1", customerId: customerId.toString() },
        }));

        let findCall = 0;
        let rolledBack = false;
        mock.method(orderCollection, "findOne", async () => openOrder);
        mock.method(orderCollection, "find", () => {
            findCall += 1;
            return mockFindSortArray(findCall === 1 ? [openOrder] : [webhookExpiredOrder]);
        });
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
        mock.method(orderCollection, "updateMany", async () => ({ modifiedCount: 1 }));
        mock.method(paymentCollection, "updateMany", async () => ({ modifiedCount: 0 }));

        await assert.rejects(
            () =>
                orderCancellationService.cancelCustomerOrder(
                    customerId.toString(),
                    openOrder._id.toString(),
                ),
            (err: { statusCode?: number }) => err.statusCode === 409,
        );
        assert.equal(rolledBack, true);
    });
});
