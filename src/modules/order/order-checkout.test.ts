import assert from "node:assert/strict";
import { after, afterEach, describe, it, mock } from "node:test";
import { ObjectId } from "mongodb";

process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/greenbasket_test";
process.env.MONGODB_DB_NAME = "greenbasket_test";
process.env.BETTER_AUTH_SECRET =
    process.env.BETTER_AUTH_SECRET || "test-secret-key-for-unit-tests-only";
process.env.STRIPE_SECRET_KEY = "sk_test_dummy_key_for_unit_tests";

const { client, disconnectFromMongoDB } = await import("../../config/db.ts");
const { getStripe } = await import("../../config/stripe.ts");
const { cartCollection } = await import("../cart/cart.model.ts");
const { default: cartService } = await import("../cart/cart.service.ts");
const { paymentCollection } = await import("../payment/payment.model.ts");
const { productCollection } = await import("../product/product.model.ts");
const { orderCollection } = await import("./order.model.ts");
const { default: orderService } = await import("./order.service.ts");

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

describe("S13-S14 Checkout Idempotency, Atomic Stock & Multi-Store COD/Stripe", () => {
    after(async () => {
        await disconnectFromMongoDB();
    });

    afterEach(() => {
        mock.restoreAll();
    });

    const delivery = {
        name: "Alice Customer",
        phone: "01700000000",
        address: "12 Green Road, Dhaka",
    };

    it("rejects empty cart with 400 EMPTY_CART", async () => {
        const customerId = new ObjectId();
        mock.method(client, "startSession", () => ({
            async withTransaction(fn: () => Promise<unknown>) {
                return fn();
            },
            async endSession() {},
        }));
        mock.method(cartCollection, "findOneAndUpdate", async () => ({
            _id: new ObjectId(),
            customerId,
            items: [],
            checkoutVersion: 1,
            updatedAt: new Date(),
        }));
        mock.method(orderCollection, "find", () => mockFindCursor([]));
        mock.method(orderCollection, "findOne", async () => null);

        await assert.rejects(
            () =>
                orderService.createOrder(customerId.toString(), {
                    delivery,
                    paymentMethod: "COD",
                    expectedTotalMinor: 0,
                    idempotencyKey: "idem-empty-1",
                }),
            (err: { statusCode?: number; code?: string }) =>
                err.statusCode === 400 && err.code === "EMPTY_CART",
        );
    });

    it("returns original order group on same customerId+idempotencyKey retry even when cart is empty", async () => {
        const customerId = new ObjectId();
        const existingOrder = {
            _id: new ObjectId(),
            checkoutId: "chk_existing_1",
            orderNumber: "GB-2026-000010",
            idempotencyKey: "idem-retry-1",
            customerId,
            storeId: new ObjectId(),
            storeName: "Store A",
            items: [],
            delivery,
            subtotalMinor: 10000,
            discountMinor: 0,
            deliveryFeeMinor: 6000,
            totalMinor: 16000,
            currency: "BDT" as const,
            paymentMethod: "COD" as const,
            paymentStatus: "UNPAID" as const,
            orderStatus: "PENDING" as const,
            stockState: "DEDUCTED" as const,
            reservationExpiresAt: null,
            stripeSessionId: null,
            stripeCreationState: null,
            createdAt: new Date(),
            updatedAt: new Date(),
        };

        mock.method(client, "startSession", () => ({
            async withTransaction(fn: () => Promise<unknown>) {
                return fn();
            },
            async endSession() {},
        }));
        mock.method(cartCollection, "findOneAndUpdate", async () => ({
            _id: new ObjectId(),
            customerId,
            items: [],
            checkoutVersion: 2,
            updatedAt: new Date(),
        }));
        mock.method(orderCollection, "find", () => mockFindCursor([existingOrder]));

        const result = await orderService.createOrder(customerId.toString(), {
            delivery,
            paymentMethod: "COD",
            expectedTotalMinor: 99999,
            idempotencyKey: "idem-retry-1",
        });

        assert.equal(result.reused, true);
        assert.equal(result.data.checkoutId, "chk_existing_1");
        assert.equal(result.data.totalMinor, 16000);
    });

    it("blocks new COD or Stripe checkout with 409 ACTIVE_CHECKOUT_EXISTS when unpaid Stripe checkout is active", async () => {
        const customerId = new ObjectId();
        const activeOrderId = new ObjectId();

        mock.method(client, "startSession", () => ({
            async withTransaction(fn: () => Promise<unknown>) {
                return fn();
            },
            async endSession() {},
        }));
        mock.method(cartCollection, "findOneAndUpdate", async () => ({
            _id: new ObjectId(),
            customerId,
            items: [{ productId: new ObjectId(), qty: 1, addedAt: new Date() }],
            checkoutVersion: 1,
            updatedAt: new Date(),
        }));
        mock.method(orderCollection, "find", () => mockFindCursor([]));
        mock.method(orderCollection, "findOne", async () => ({
            _id: activeOrderId,
            checkoutId: "chk_active_stripe",
        }));

        await assert.rejects(
            () =>
                orderService.createOrder(customerId.toString(), {
                    delivery,
                    paymentMethod: "COD",
                    expectedTotalMinor: 16000,
                    idempotencyKey: "idem-new-cod",
                }),
            (err: { statusCode?: number; code?: string; activeCheckout?: { checkoutId: string } }) =>
                err.statusCode === 409 &&
                err.code === "ACTIVE_CHECKOUT_EXISTS" &&
                err.activeCheckout?.checkoutId === "chk_active_stripe",
        );
    });

    it("returns 409 TOTAL_CHANGED on price drift and 409 INSUFFICIENT_STOCK on concurrent stock race", async () => {
        const customerId = new ObjectId();
        const storeId = new ObjectId();
        const productId = new ObjectId();
        const addedAt = new Date();

        mock.method(client, "startSession", () => ({
            async withTransaction(fn: () => Promise<unknown>) {
                return fn();
            },
            async endSession() {},
        }));
        mock.method(cartCollection, "findOneAndUpdate", async () => ({
            _id: new ObjectId(),
            customerId,
            items: [{ productId, qty: 1, addedAt }],
            checkoutVersion: 1,
            updatedAt: new Date(),
        }));
        mock.method(orderCollection, "find", () => mockFindCursor([]));
        mock.method(orderCollection, "findOne", async () => null);
        mock.method(cartService, "loadCustomerCart", async () => ({
            id: new ObjectId().toString(),
            items: [
                {
                    productId: productId.toString(),
                    name: "Mango",
                    imageUrl: "https://i.ibb.co/m.jpg",
                    unit: "1 kg",
                    storeId: storeId.toString(),
                    storeName: "Store A",
                    priceMinor: 12000,
                    discountPriceMinor: null,
                    effectivePriceMinor: 12000,
                    qty: 1,
                    stock: 1,
                    lineTotalMinor: 12000,
                    lineDiscountMinor: 0,
                    isAvailable: true,
                },
            ],
            totalQty: 1,
            subtotalMinor: 12000,
            discountMinor: 0,
            totalMinor: 12000,
            warnings: [],
            updatedAt: new Date().toISOString(),
        }));

        // Drift: expected 10000 + 6000 = 16000, actual 12000 + 6000 = 18000
        await assert.rejects(
            () =>
                orderService.createOrder(customerId.toString(), {
                    delivery,
                    paymentMethod: "COD",
                    expectedTotalMinor: 16000,
                    idempotencyKey: "idem-drift-1",
                }),
            (err: { statusCode?: number; code?: string; summary?: { totalMinor: number } }) =>
                err.statusCode === 409 &&
                err.code === "TOTAL_CHANGED" &&
                err.summary?.totalMinor === 18000,
        );

        // Concurrent last-unit race: atomic updateOne returns modifiedCount: 0 -> 409 INSUFFICIENT_STOCK
        mock.method(productCollection, "updateOne", async () => ({
            acknowledged: true,
            matchedCount: 0,
            modifiedCount: 0,
            upsertedCount: 0,
            upsertedId: null,
        }));

        await assert.rejects(
            () =>
                orderService.createOrder(customerId.toString(), {
                    delivery,
                    paymentMethod: "COD",
                    expectedTotalMinor: 18000,
                    idempotencyKey: "idem-race-1",
                }),
            (err: { statusCode?: number; code?: string }) =>
                err.statusCode === 409 && err.code === "INSUFFICIENT_STOCK",
        );
    });

    it("creates store-wise COD orders with 6000 delivery per store and clears matching cart lines", async () => {
        const customerId = new ObjectId();
        const storeA = new ObjectId();
        const storeB = new ObjectId();
        const prodA = new ObjectId();
        const prodB = new ObjectId();
        const addedAtA = new Date("2026-12-20T01:00:00.000Z");
        const addedAtB = new Date("2026-12-20T02:00:00.000Z");

        const insertedOrders: Array<Record<string, unknown>> = [];
        const insertedPayments: Array<Record<string, unknown>> = [];
        let updatedCartItems: unknown[] = [];

        mock.method(client, "startSession", () => ({
            async withTransaction(fn: () => Promise<unknown>) {
                return fn();
            },
            async endSession() {},
        }));
        mock.method(cartCollection, "findOneAndUpdate", async () => ({
            _id: new ObjectId(),
            customerId,
            items: [
                { productId: prodA, qty: 2, addedAt: addedAtA },
                { productId: prodB, qty: 1, addedAt: addedAtB },
            ],
            checkoutVersion: 1,
            updatedAt: new Date(),
        }));
        mock.method(orderCollection, "find", () => mockFindCursor([]));
        mock.method(orderCollection, "findOne", async () => null);
        mock.method(cartService, "loadCustomerCart", async () => ({
            id: new ObjectId().toString(),
            items: [
                {
                    productId: prodA.toString(),
                    name: "Apple",
                    imageUrl: "https://i.ibb.co/a.jpg",
                    unit: "1 kg",
                    storeId: storeA.toString(),
                    storeName: "Store A",
                    priceMinor: 10000,
                    discountPriceMinor: null,
                    effectivePriceMinor: 10000,
                    qty: 2,
                    stock: 5,
                    lineTotalMinor: 20000,
                    lineDiscountMinor: 0,
                    isAvailable: true,
                },
                {
                    productId: prodB.toString(),
                    name: "Bread",
                    imageUrl: "https://i.ibb.co/b.jpg",
                    unit: "1 pc",
                    storeId: storeB.toString(),
                    storeName: "Store B",
                    priceMinor: 8000,
                    discountPriceMinor: null,
                    effectivePriceMinor: 8000,
                    qty: 1,
                    stock: 3,
                    lineTotalMinor: 8000,
                    lineDiscountMinor: 0,
                    isAvailable: true,
                },
            ],
            totalQty: 3,
            subtotalMinor: 28000,
            discountMinor: 0,
            totalMinor: 28000,
            warnings: [],
            updatedAt: new Date().toISOString(),
        }));
        mock.method(productCollection, "updateOne", async () => ({
            acknowledged: true,
            matchedCount: 1,
            modifiedCount: 1,
            upsertedCount: 0,
            upsertedId: null,
        }));
        mock.method(orderCollection, "insertOne", async (doc: Record<string, unknown>) => {
            const insertedId = new ObjectId();
            insertedOrders.push({ ...doc, _id: insertedId });
            return { acknowledged: true, insertedId };
        });
        mock.method(paymentCollection, "insertOne", async (doc: Record<string, unknown>) => {
            const insertedId = new ObjectId();
            insertedPayments.push({ ...doc, _id: insertedId });
            return { acknowledged: true, insertedId };
        });
        mock.method(cartCollection, "updateOne", async (_filter: unknown, update: { $set: { items: unknown[] } }) => {
            updatedCartItems = update.$set.items;
            return { acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0, upsertedId: null };
        });

        // 28000 + 2 * 6000 = 40000
        const result = await orderService.createOrder(customerId.toString(), {
            delivery,
            paymentMethod: "COD",
            expectedTotalMinor: 40000,
            idempotencyKey: "idem-cod-multi",
        });

        assert.equal(result.reused, false);
        assert.equal(insertedOrders.length, 2);
        assert.equal(insertedPayments.length, 2);
        assert.equal(result.data.totalMinor, 40000);
        assert.equal(insertedOrders[0]?.deliveryFeeMinor, 6000);
        assert.equal(insertedOrders[0]?.totalMinor, 26000);
        assert.equal(insertedOrders[1]?.totalMinor, 14000);
        assert.equal(insertedPayments[0]?.provider, "COD");
        assert.equal(insertedPayments[0]?.status, "PENDING");
        assert.deepEqual(updatedCartItems, []);
    });

    it("creates combined Stripe Checkout Session for sum(order.totalMinor) and reserves stock", async () => {
        const customerId = new ObjectId();
        const storeA = new ObjectId();
        const prodA = new ObjectId();
        const addedAt = new Date();
        let capturedStripeAmount = 0;

        let reservedOrders: Array<Record<string, unknown>> = [];
        mock.method(client, "startSession", () => ({
            async withTransaction(fn: () => Promise<unknown>) {
                return fn();
            },
            async endSession() {},
        }));
        mock.method(cartCollection, "findOneAndUpdate", async () => ({
            _id: new ObjectId(),
            customerId,
            items: [{ productId: prodA, qty: 1, addedAt }],
            checkoutVersion: 1,
            updatedAt: new Date(),
        }));
        mock.method(orderCollection, "find", () => mockFindCursor(reservedOrders));
        mock.method(orderCollection, "findOne", async () => null);
        mock.method(cartService, "loadCustomerCart", async () => ({
            id: new ObjectId().toString(),
            items: [
                {
                    productId: prodA.toString(),
                    name: "Tea",
                    imageUrl: "https://i.ibb.co/t.jpg",
                    unit: "250 g",
                    storeId: storeA.toString(),
                    storeName: "Store A",
                    priceMinor: 15000,
                    discountPriceMinor: null,
                    effectivePriceMinor: 15000,
                    qty: 1,
                    stock: 4,
                    lineTotalMinor: 15000,
                    lineDiscountMinor: 0,
                    isAvailable: true,
                },
            ],
            totalQty: 1,
            subtotalMinor: 15000,
            discountMinor: 0,
            totalMinor: 15000,
            warnings: [],
            updatedAt: new Date().toISOString(),
        }));
        mock.method(productCollection, "updateOne", async () => ({
            acknowledged: true,
            matchedCount: 1,
            modifiedCount: 1,
            upsertedCount: 0,
            upsertedId: null,
        }));
        mock.method(orderCollection, "insertOne", async (doc: Record<string, unknown>) => {
            const insertedId = new ObjectId();
            reservedOrders.push({ ...doc, _id: insertedId });
            return { acknowledged: true, insertedId };
        });
        mock.method(paymentCollection, "insertOne", async () => ({
            acknowledged: true,
            insertedId: new ObjectId(),
        }));
        mock.method(orderCollection, "updateMany", async (_filter: unknown, update: { $set: Record<string, unknown> }) => {
            reservedOrders = reservedOrders.map((o) => ({ ...o, ...update.$set }));
            return { acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0, upsertedId: null };
        });
        const sessionsProto = Object.getPrototypeOf(getStripe().checkout.sessions);
        mock.method(sessionsProto, "create", async (params: {
            line_items: Array<{ price_data: { unit_amount: number }; quantity?: number }>;
            metadata?: Record<string, string>;
        }) => {
            capturedStripeAmount = params.line_items.reduce(
                (sum, item) => sum + item.price_data.unit_amount * (item.quantity ?? 1),
                0,
            );
            return {
                id: "cs_test_combined_1",
                mode: "payment",
                livemode: false,
                status: "open",
                currency: "bdt",
                amount_total: 21000,
                url: "https://checkout.stripe.com/pay/cs_test_combined_1",
                expires_at: Math.floor(Date.now() / 1000) + 1800,
                metadata: params.metadata ?? {},
            };
        });

        const result = await orderService.createOrder(customerId.toString(), {
            delivery,
            paymentMethod: "STRIPE",
            expectedTotalMinor: 21000,
            idempotencyKey: "idem-stripe-1",
        });

        assert.equal(capturedStripeAmount, 21000);
        assert.equal(result.data.checkoutUrl, "https://checkout.stripe.com/pay/cs_test_combined_1");
        assert.equal(reservedOrders[0]?.stockState, "RESERVED");
        assert.equal(reservedOrders[0]?.stripeSessionId, "cs_test_combined_1");
    });
});
