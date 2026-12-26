import assert from "node:assert/strict";
import http from "node:http";
import { after, afterEach, beforeEach, describe, it, mock } from "node:test";
import { ObjectId } from "mongodb";

process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/greenbasket_test";
process.env.MONGODB_DB_NAME = "greenbasket_test";
process.env.BETTER_AUTH_SECRET =
    process.env.BETTER_AUTH_SECRET || "test-secret-key-for-unit-tests-only";

const { default: app } = await import("../../app.ts");
const { client, disconnectFromMongoDB } = await import("../../config/db.ts");
const { paymentCollection } = await import("../payment/payment.model.ts");
const { productCollection } = await import("../product/product.model.ts");
const { orderCollection } = await import("./order.model.ts");
const { default: orderCancellationService } = await import(
    "./order-cancellation.service.ts"
);
const { default: orderQueryService } = await import("./order-query.service.ts");
const { default: orderService } = await import("./order.service.ts");
type OrderRecord = import("./order.model.ts").OrderRecord;

function makeOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
    const id = overrides._id ?? new ObjectId();
    const customerId = overrides.customerId ?? new ObjectId();
    const storeId = overrides.storeId ?? new ObjectId();
    const now = new Date("2026-12-26T07:00:00.000Z");

    return {
        _id: id,
        checkoutId: "chk_cancel_1",
        orderNumber: "GB-2026-000201",
        idempotencyKey: "idem-cancel-1",
        customerId,
        storeId,
        storeName: "Green Mart",
        items: [
            {
                productId: new ObjectId(),
                name: "Tomatoes",
                imageUrl: "https://example.com/tomato.jpg",
                unit: "1 kg",
                qty: 3,
                unitPriceMinor: 8000,
                discountPriceMinor: null,
                lineTotalMinor: 24000,
                cartItemAddedAt: now,
            },
        ],
        delivery: {
            name: "Alice",
            phone: "01700000000",
            address: "Dhaka",
        },
        subtotalMinor: 24000,
        discountMinor: 0,
        deliveryFeeMinor: 6000,
        totalMinor: 30000,
        currency: "BDT",
        paymentMethod: "COD",
        paymentStatus: "UNPAID",
        orderStatus: "CONFIRMED",
        stockState: "DEDUCTED",
        createdAt: now,
        updatedAt: now,
        ...overrides,
    };
}

describe("S16.3 Individual Unpaid COD Cancellation", () => {
    after(async () => {
        await disconnectFromMongoDB();
    });

    afterEach(() => {
        mock.restoreAll();
    });

    beforeEach(() => {
        mock.method(client, "connect", async () => client);
    });

    it("cancels eligible unpaid COD order atomically and restores stock", async () => {
        const customerId = new ObjectId();
        const storeId = new ObjectId();
        const order = makeOrder({ customerId, storeId });
        const payment = {
            _id: new ObjectId(),
            orderId: order._id,
            checkoutId: order.checkoutId,
            orderNumber: order.orderNumber,
            customerId,
            storeId,
            provider: "COD" as const,
            type: "CHARGE" as const,
            status: "PENDING" as const,
            amountMinor: order.totalMinor,
            currency: "BDT" as const,
            transactionId: null,
            recordedAt: order.createdAt,
            updatedAt: order.updatedAt,
        };

        let txCommitted = false;
        let restoredQty = 0;
        mock.method(client, "startSession", () => ({
            async withTransaction(fn: () => Promise<void>) {
                await fn();
                txCommitted = true;
            },
            async endSession() {},
        }));
        mock.method(orderCollection, "findOne", async () => ({ ...order }));
        mock.method(orderCollection, "updateOne", async (_f: unknown, u: { $set: Partial<OrderRecord> }) => {
            Object.assign(order, u.$set);
            return { modifiedCount: 1 };
        });
        mock.method(paymentCollection, "findOne", async () => ({ ...payment }));
        mock.method(paymentCollection, "updateOne", async (_f: unknown, u: { $set: Record<string, unknown> }) => {
            Object.assign(payment, u.$set);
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
                    paymentSummary: { status: payment.status },
                }) as never,
        );

        const detail = await orderCancellationService.cancelCustomerOrder(
            customerId.toString(),
            order._id.toString(),
        );

        assert.equal(txCommitted, true);
        assert.equal(restoredQty, 3);
        assert.equal(detail.orderStatus, "CANCELLED");
        assert.equal(detail.paymentStatus, "CANCELLED");
        assert.equal(detail.stockState, "RESTORED");
        assert.equal(detail.paymentSummary?.status, "CANCELLED");
    });

    it("is idempotent on repeat cancellation without double-restoring stock", async () => {
        const customerId = new ObjectId();
        const order = makeOrder({
            customerId,
            orderStatus: "CANCELLED",
            paymentStatus: "CANCELLED",
            stockState: "RESTORED",
        });

        let sessionStarted = false;
        mock.method(client, "startSession", () => {
            sessionStarted = true;
            return {} as never;
        });
        mock.method(orderCollection, "findOne", async () => order);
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

        assert.equal(sessionStarted, false);
        assert.equal(detail.orderStatus, "CANCELLED");
        assert.equal(detail.paymentStatus, "CANCELLED");
    });

    it("rejects PAID COD orders and ineligible statuses with 409", async () => {
        const customerId = new ObjectId();

        for (const overrides of [
            { paymentStatus: "PAID" as const },
            { orderStatus: "PROCESSING" as const },
            { orderStatus: "DELIVERED" as const, paymentStatus: "PAID" as const },
            { stockState: "RESTORED" as const },
        ]) {
            mock.restoreAll();
            mock.method(orderCollection, "findOne", async () =>
                makeOrder({ customerId, ...overrides }),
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

    it("enforces customer and manager store isolation with 404", async () => {
        mock.method(orderCollection, "findOne", async () => null);

        await assert.rejects(
            () =>
                orderCancellationService.cancelCustomerOrder(
                    new ObjectId().toString(),
                    new ObjectId().toString(),
                ),
            (err: { statusCode?: number }) => err.statusCode === 404,
        );

        await assert.rejects(
            () =>
                orderCancellationService.cancelManagerOrder(
                    {
                        id: new ObjectId().toString(),
                        role: "MANAGER",
                        managerStatus: "ACTIVE",
                        assignedStoreId: new ObjectId(),
                    },
                    new ObjectId(),
                    new ObjectId().toString(),
                ),
            (err: { statusCode?: number }) => err.statusCode === 404,
        );
    });

    it("rolls back transaction if product record is missing during stock restoration", async () => {
        const customerId = new ObjectId();
        const storeId = new ObjectId();
        const order = makeOrder({ customerId, storeId });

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
        mock.method(orderCollection, "updateOne", async () => ({ modifiedCount: 1 }));
        mock.method(paymentCollection, "findOne", async () => ({
            _id: new ObjectId(),
            orderId: order._id,
            checkoutId: order.checkoutId,
            customerId,
            storeId,
            provider: "COD",
            type: "CHARGE",
            status: "PENDING",
            amountMinor: order.totalMinor,
            currency: "BDT",
        }));
        mock.method(paymentCollection, "updateOne", async () => ({ modifiedCount: 1 }));
        mock.method(productCollection, "updateOne", async () => ({ modifiedCount: 0 }));

        await assert.rejects(
            () =>
                orderCancellationService.cancelCustomerOrder(
                    customerId.toString(),
                    order._id.toString(),
                ),
            (err: { statusCode?: number }) => err.statusCode === 409,
        );
        assert.equal(rolledBack, true);
    });

    it("rolls back transaction if CHARGE allocation is missing or inconsistent", async () => {
        const customerId = new ObjectId();
        const storeId = new ObjectId();
        const order = makeOrder({ customerId, storeId });

        let rolledBack = false;
        let productRestored = false;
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
        mock.method(orderCollection, "updateOne", async () => ({ modifiedCount: 1 }));
        mock.method(paymentCollection, "findOne", async () => ({
            _id: new ObjectId(),
            orderId: order._id,
            checkoutId: order.checkoutId,
            customerId: new ObjectId(),
            storeId,
            provider: "COD",
            type: "CHARGE",
            status: "PENDING",
            amountMinor: order.totalMinor,
            currency: "BDT",
        }));
        mock.method(productCollection, "updateOne", async () => {
            productRestored = true;
            return { modifiedCount: 1 };
        });

        await assert.rejects(
            () =>
                orderCancellationService.cancelCustomerOrder(
                    customerId.toString(),
                    order._id.toString(),
                ),
            (err: { statusCode?: number }) => err.statusCode === 409,
        );
        assert.equal(rolledBack, true);
        assert.equal(productRestored, false);
    });

    it("preserves per-order statuses in mixed multi-store COD checkout payment status", async () => {
        const customerId = new ObjectId();
        const checkoutId = "chk_mixed_cod_1";
        const cancelledOrder = makeOrder({
            customerId,
            checkoutId,
            orderNumber: "GB-2026-000301",
            storeName: "Store A",
            orderStatus: "CANCELLED",
            paymentStatus: "CANCELLED",
            stockState: "RESTORED",
        });
        const pendingOrder = makeOrder({
            customerId,
            checkoutId,
            orderNumber: "GB-2026-000302",
            storeName: "Store B",
            orderStatus: "PENDING",
            paymentStatus: "UNPAID",
            stockState: "DEDUCTED",
        });
        const deliveredOrder = makeOrder({
            customerId,
            checkoutId,
            orderNumber: "GB-2026-000303",
            storeName: "Store C",
            orderStatus: "DELIVERED",
            paymentStatus: "PAID",
            stockState: "DEDUCTED",
        });

        mock.method(orderCollection, "find", () => ({
            sort: () => ({
                toArray: async () => [cancelledOrder, pendingOrder, deliveredOrder],
            }),
        }));
        mock.method(paymentCollection, "find", () => ({
            toArray: async () => [],
        }));

        const statusData = await orderService.getCheckoutPaymentStatus(
            customerId.toString(),
            checkoutId,
        );

        assert.equal(statusData.orders.length, 3);
        assert.deepEqual(
            statusData.orders.map((o) => ({
                storeName: o.storeName,
                orderStatus: o.orderStatus,
                paymentStatus: o.paymentStatus,
            })),
            [
                { storeName: "Store A", orderStatus: "CANCELLED", paymentStatus: "CANCELLED" },
                { storeName: "Store B", orderStatus: "PENDING", paymentStatus: "UNPAID" },
                { storeName: "Store C", orderStatus: "DELIVERED", paymentStatus: "PAID" },
            ],
        );
    });

    it("blocks guest access with 401 on POST /api/v1/orders/:id/cancel", async () => {
        const server = http.createServer(app);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address() as { port: number };
        const baseUrl = `http://127.0.0.1:${address.port}`;

        try {
            const response = await fetch(
                `${baseUrl}/api/v1/orders/${new ObjectId().toString()}/cancel`,
                { method: "POST" },
            );
            assert.equal(response.status, 401);
        } finally {
            await new Promise<void>((resolve, reject) =>
                server.close((err) => (err ? reject(err) : resolve())),
            );
        }
    });
});
