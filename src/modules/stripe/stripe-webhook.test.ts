import assert from "node:assert/strict";
import { after, afterEach, describe, it, mock } from "node:test";
import { MongoServerError, ObjectId } from "mongodb";

process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/greenbasket_test";
process.env.MONGODB_DB_NAME = "greenbasket_test";
process.env.BETTER_AUTH_SECRET =
    process.env.BETTER_AUTH_SECRET || "test-secret-key-for-unit-tests-only";
process.env.STRIPE_SECRET_KEY = "sk_test_dummy_key_for_unit_tests";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_dummy_secret";

const { client, disconnectFromMongoDB } = await import("../../config/db.ts");
const { getStripe } = await import("../../config/stripe.ts");
const { cartCollection } = await import("../cart/cart.model.ts");
const { orderCollection } = await import("../order/order.model.ts");
const { paymentCollection } = await import("../payment/payment.model.ts");
const { productCollection } = await import("../product/product.model.ts");
const { handleStripeWebhook } = await import("./stripe-webhook.service.ts");
const { webhookEventCollection } = await import("./webhook.model.ts");

function mockFindCursor<T>(rows: T[]) {
    return {
        sort() {
            return this;
        },
        async toArray() {
            return rows;
        },
    };
}

describe("S15 Stripe Webhook Verification, Idempotency & Stock Release", () => {
    after(async () => {
        await disconnectFromMongoDB();
    });

    afterEach(() => {
        mock.restoreAll();
    });

    it("rejects missing or invalid Stripe webhook signatures with 400", async () => {
        await assert.rejects(
            () => handleStripeWebhook(Buffer.from("{}"), undefined),
            (err: { statusCode?: number }) => err.statusCode === 400,
        );

        mock.method(getStripe().webhooks, "constructEvent", () => {
            throw new Error("Invalid signature");
        });

        await assert.rejects(
            () => handleStripeWebhook(Buffer.from("{}"), "t=1,v1=bad"),
            (err: { statusCode?: number }) => err.statusCode === 400,
        );
    });

    it("rejects mismatched combined amount with 400 without fulfilling orders", async () => {
        const checkoutId = "chk_mismatch_1";
        const orderId = new ObjectId();

        mock.method(getStripe().webhooks, "constructEvent", () => ({
            id: "evt_mismatch_1",
            type: "checkout.session.completed",
            data: {
                object: {
                    id: "cs_test_1",
                    status: "complete",
                    payment_status: "paid",
                    amount_total: 10000, // mismatched vs 20000
                    currency: "bdt",
                    payment_intent: "pi_test_1",
                    metadata: { checkoutId },
                },
            },
        }));
        mock.method(orderCollection, "find", () =>
            mockFindCursor([
                {
                    _id: orderId,
                    checkoutId,
                    totalMinor: 20000,
                    currency: "BDT",
                    paymentMethod: "STRIPE",
                    stripeSessionId: "cs_test_1",
                },
            ]),
        );

        await assert.rejects(
            () => handleStripeWebhook(Buffer.from("{}"), "sig_valid"),
            (err: { statusCode?: number }) => err.statusCode === 400,
        );
    });

    it("fulfills paid orders once and clears only matching productId+cartItemAddedAt cart lines", async () => {
        const checkoutId = "chk_paid_1";
        const customerId = new ObjectId();
        const prodPurchased = new ObjectId();
        const prodUnrelated = new ObjectId();
        const purchasedAddedAt = new Date("2026-12-20T01:00:00.000Z");
        const readdedLaterAt = new Date("2026-12-20T02:00:00.000Z");

        const orderDoc = {
            _id: new ObjectId(),
            checkoutId,
            customerId,
            storeId: new ObjectId(),
            totalMinor: 20000,
            currency: "BDT",
            paymentMethod: "STRIPE",
            paymentStatus: "UNPAID",
            stockState: "RESERVED",
            stripeSessionId: "cs_test_paid_1",
            items: [
                {
                    productId: prodPurchased,
                    qty: 2,
                    cartItemAddedAt: purchasedAddedAt,
                },
            ],
        };

        let savedCartItems: Array<{ productId: ObjectId; qty: number; addedAt: Date }> = [];

        mock.method(getStripe().webhooks, "constructEvent", () => ({
            id: "evt_paid_1",
            type: "checkout.session.completed",
            data: {
                object: {
                    id: "cs_test_paid_1",
                    mode: "payment",
                    livemode: false,
                    status: "complete",
                    payment_status: "paid",
                    amount_total: 20000,
                    currency: "bdt",
                    payment_intent: "pi_test_paid_1",
                    metadata: { checkoutId, customerId: customerId.toString() },
                },
            },
        }));
        mock.method(client, "startSession", () => ({
            async withTransaction(fn: () => Promise<unknown>) {
                return fn();
            },
            async endSession() {},
        }));
        mock.method(orderCollection, "find", () => mockFindCursor([orderDoc]));
        mock.method(webhookEventCollection, "insertOne", async () => ({
            acknowledged: true,
            insertedId: new ObjectId(),
        }));
        mock.method(orderCollection, "updateMany", async () => ({
            acknowledged: true,
            matchedCount: 1,
            modifiedCount: 1,
            upsertedCount: 0,
            upsertedId: null,
        }));
        mock.method(paymentCollection, "find", () =>
            mockFindCursor([
                {
                    _id: new ObjectId(),
                    orderId: orderDoc._id,
                    checkoutId,
                    customerId,
                    provider: "STRIPE",
                    type: "CHARGE",
                    status: "PENDING",
                    amountMinor: 20000,
                    currency: "BDT",
                },
            ]),
        );
        mock.method(paymentCollection, "updateMany", async () => ({
            acknowledged: true,
            matchedCount: 1,
            modifiedCount: 1,
            upsertedCount: 0,
            upsertedId: null,
        }));
        mock.method(cartCollection, "findOne", async () => ({
            _id: new ObjectId(),
            customerId,
            items: [
                { productId: prodPurchased, qty: 2, addedAt: purchasedAddedAt },
                { productId: prodPurchased, qty: 1, addedAt: readdedLaterAt }, // removed & re-added -> keep
                { productId: prodUnrelated, qty: 3, addedAt: readdedLaterAt }, // unrelated -> keep
            ],
        }));
        mock.method(cartCollection, "updateOne", async (_filter: unknown, update: { $set: { items: typeof savedCartItems } }) => {
            savedCartItems = update.$set.items;
            return { acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0, upsertedId: null };
        });

        const result = await handleStripeWebhook(Buffer.from("{}"), "sig_valid");
        assert.deepEqual(result, { received: true, duplicate: false });
        assert.equal(savedCartItems.length, 2);
        assert.equal(savedCartItems[0]?.addedAt.getTime(), readdedLaterAt.getTime());
        assert.equal(savedCartItems[1]?.productId.toString(), prodUnrelated.toString());
    });

    it("ignores duplicate webhook eventId (11000) without re-fulfilling", async () => {
        const checkoutId = "chk_dup_1";
        const customerId = new ObjectId();
        let orderUpdates = 0;

        mock.method(getStripe().webhooks, "constructEvent", () => ({
            id: "evt_dup_1",
            type: "checkout.session.completed",
            data: {
                object: {
                    id: "cs_test_dup_1",
                    mode: "payment",
                    livemode: false,
                    status: "complete",
                    payment_status: "paid",
                    amount_total: 20000,
                    currency: "bdt",
                    payment_intent: "pi_test_dup_1",
                    metadata: { checkoutId, customerId: customerId.toString() },
                },
            },
        }));
        mock.method(client, "startSession", () => ({
            async withTransaction(fn: () => Promise<unknown>) {
                return fn();
            },
            async endSession() {},
        }));
        mock.method(orderCollection, "find", () =>
            mockFindCursor([
                {
                    _id: new ObjectId(),
                    checkoutId,
                    customerId,
                    totalMinor: 20000,
                    currency: "BDT",
                    paymentMethod: "STRIPE",
                    paymentStatus: "PAID",
                    stockState: "FINALIZED",
                    stripeSessionId: "cs_test_dup_1",
                    items: [],
                },
            ]),
        );
        mock.method(webhookEventCollection, "insertOne", async () => {
            throw new MongoServerError({ code: 11000, message: "E11000 eventId" });
        });
        mock.method(webhookEventCollection, "findOne", async () => ({
            _id: new ObjectId(),
            eventId: "evt_dup_1",
            type: "checkout.session.completed",
            processedAt: new Date(),
        }));
        mock.method(orderCollection, "updateMany", async () => {
            orderUpdates += 1;
            return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 0, upsertedId: null };
        });

        const result = await handleStripeWebhook(Buffer.from("{}"), "sig_valid");
        assert.deepEqual(result, { received: true, duplicate: true });
        assert.equal(orderUpdates, 0);
    });

    it("releases reserved stock once on checkout.session.expired", async () => {
        const checkoutId = "chk_exp_1";
        const customerId = new ObjectId();
        const prodId = new ObjectId();
        let stockRestored = 0;

        mock.method(getStripe().webhooks, "constructEvent", () => ({
            id: "evt_exp_1",
            type: "checkout.session.expired",
            data: {
                object: {
                    id: "cs_test_exp_1",
                    mode: "payment",
                    livemode: false,
                    status: "expired",
                    payment_status: "unpaid",
                    amount_total: 15000,
                    currency: "bdt",
                    metadata: { checkoutId, customerId: customerId.toString() },
                },
            },
        }));
        mock.method(client, "startSession", () => ({
            async withTransaction(fn: () => Promise<unknown>) {
                return fn();
            },
            async endSession() {},
        }));
        const expOrderId = new ObjectId();
        mock.method(orderCollection, "find", () =>
            mockFindCursor([
                {
                    _id: expOrderId,
                    checkoutId,
                    customerId,
                    storeId: new ObjectId(),
                    totalMinor: 15000,
                    currency: "BDT",
                    paymentMethod: "STRIPE",
                    paymentStatus: "UNPAID",
                    stockState: "RESERVED",
                    stripeSessionId: "cs_test_exp_1",
                    items: [{ productId: prodId, qty: 3 }],
                },
            ]),
        );
        mock.method(paymentCollection, "find", () =>
            mockFindCursor([
                {
                    _id: new ObjectId(),
                    orderId: expOrderId,
                    checkoutId,
                    customerId,
                    provider: "STRIPE",
                    type: "CHARGE",
                    status: "PENDING",
                    amountMinor: 15000,
                    currency: "BDT",
                },
            ]),
        );
        mock.method(webhookEventCollection, "insertOne", async () => ({
            acknowledged: true,
            insertedId: new ObjectId(),
        }));
        mock.method(orderCollection, "updateMany", async () => ({
            acknowledged: true,
            matchedCount: 1,
            modifiedCount: 1,
            upsertedCount: 0,
            upsertedId: null,
        }));
        mock.method(productCollection, "updateOne", async (_filter: unknown, update: { $inc: { stock: number } }) => {
            stockRestored += update.$inc.stock;
            return { acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0, upsertedId: null };
        });
        mock.method(paymentCollection, "updateMany", async () => ({
            acknowledged: true,
            matchedCount: 1,
            modifiedCount: 1,
            upsertedCount: 0,
            upsertedId: null,
        }));

        const result = await handleStripeWebhook(Buffer.from("{}"), "sig_valid");
        assert.deepEqual(result, { received: true, duplicate: false });
        assert.equal(stockRestored, 3);
    });
});
