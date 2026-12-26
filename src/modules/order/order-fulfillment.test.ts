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
const { paymentCollection } = await import("../payment/payment.model.ts");
const { OrderController } = await import("./order.controller.ts");
const { orderCollection } = await import("./order.model.ts");
const { default: orderFulfillmentService } = await import(
    "./order-fulfillment.service.ts"
);
const { default: orderQueryService } = await import("./order-query.service.ts");
type OrderRecord = import("./order.model.ts").OrderRecord;

function makeOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
    const id = overrides._id ?? new ObjectId();
    const customerId = overrides.customerId ?? new ObjectId();
    const storeId = overrides.storeId ?? new ObjectId();
    const now = new Date("2026-12-26T06:00:00.000Z");

    return {
        _id: id,
        checkoutId: "chk_fulfill_1",
        orderNumber: "GB-2026-000101",
        idempotencyKey: "idem-fulfill-1",
        customerId,
        storeId,
        storeName: "Green Mart",
        items: [
            {
                productId: new ObjectId(),
                name: "Spinach",
                imageUrl: "https://example.com/spinach.jpg",
                unit: "250 g",
                qty: 1,
                unitPriceMinor: 5000,
                discountPriceMinor: null,
                lineTotalMinor: 5000,
                cartItemAddedAt: now,
            },
        ],
        delivery: {
            name: "Bob Buyer",
            phone: "01711111111",
            address: "55 Lake Road, Dhaka",
        },
        subtotalMinor: 5000,
        discountMinor: 0,
        deliveryFeeMinor: 6000,
        totalMinor: 11000,
        currency: "BDT",
        paymentMethod: "COD",
        paymentStatus: "UNPAID",
        orderStatus: "PENDING",
        stockState: "DEDUCTED",
        createdAt: now,
        updatedAt: now,
        ...overrides,
    };
}

function makeActor(storeId: ObjectId) {
    return {
        id: new ObjectId().toString(),
        role: "MANAGER",
        managerStatus: "ACTIVE",
        assignedStoreId: storeId,
    };
}

describe("S16.2 Manager Order Fulfillment & COD Collection", () => {
    after(async () => {
        await disconnectFromMongoDB();
    });

    afterEach(() => {
        mock.restoreAll();
    });

    beforeEach(() => {
        mock.method(client, "connect", async () => client);
    });

    it("advances paid Stripe order through all valid statuses to DELIVERED", async () => {
        const storeId = new ObjectId();
        const actor = makeActor(storeId);
        const order = makeOrder({
            storeId,
            paymentMethod: "STRIPE",
            paymentStatus: "PAID",
            stockState: "FINALIZED",
            orderStatus: "PENDING",
        });

        const sequence = [
            "CONFIRMED",
            "PROCESSING",
            "READY_FOR_DELIVERY",
            "OUT_FOR_DELIVERY",
            "DELIVERED",
        ] as const;

        mock.method(orderCollection, "findOne", async () => ({ ...order }));
        mock.method(
            orderCollection,
            "updateOne",
            async (
                _filter: unknown,
                update: { $set: { orderStatus: OrderRecord["orderStatus"] } },
            ) => {
                order.orderStatus = update.$set.orderStatus;
                return { modifiedCount: 1 };
            },
        );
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

        for (const nextStatus of sequence) {
            const updated = await orderFulfillmentService.updateManagerOrderStatus(
                actor,
                storeId,
                order._id.toString(),
                { nextStatus },
            );
            assert.equal(updated.orderStatus, nextStatus);
        }
    });

    it("blocks unpaid Stripe orders with 409", async () => {
        const storeId = new ObjectId();
        const order = makeOrder({
            storeId,
            paymentMethod: "STRIPE",
            paymentStatus: "UNPAID",
            stockState: "RESERVED",
            orderStatus: "PENDING",
        });

        mock.method(orderCollection, "findOne", async () => order);

        await assert.rejects(
            () =>
                orderFulfillmentService.updateManagerOrderStatus(
                    makeActor(storeId),
                    storeId,
                    order._id.toString(),
                    { nextStatus: "CONFIRMED" },
                ),
            (err: { statusCode?: number }) => err.statusCode === 409,
        );
    });

    it("rejects skipped, backward, terminal, and deferred CANCELLED transitions", async () => {
        const storeId = new ObjectId();
        const actor = makeActor(storeId);

        const processingOrder = makeOrder({
            storeId,
            orderStatus: "PROCESSING",
        });
        mock.method(orderCollection, "findOne", async () => processingOrder);

        for (const badNext of ["DELIVERED", "CONFIRMED", "CANCELLED"]) {
            await assert.rejects(
                () =>
                    orderFulfillmentService.updateManagerOrderStatus(
                        actor,
                        storeId,
                        processingOrder._id.toString(),
                        { nextStatus: badNext },
                    ),
                (err: { statusCode?: number }) => err.statusCode === 409,
            );
        }

        const deliveredOrder = makeOrder({
            storeId,
            orderStatus: "DELIVERED",
            paymentStatus: "PAID",
        });
        mock.restoreAll();
        mock.method(orderCollection, "findOne", async () => deliveredOrder);

        await assert.rejects(
            () =>
                orderFulfillmentService.updateManagerOrderStatus(
                    actor,
                    storeId,
                    deliveredOrder._id.toString(),
                    { nextStatus: "DELIVERED", codCollected: true },
                ),
            (err: { statusCode?: number }) => err.statusCode === 409,
        );
    });

    it("enforces cross-store isolation with 404", async () => {
        const assignedStoreId = new ObjectId();
        let capturedQuery: Record<string, unknown> | undefined;

        mock.method(orderCollection, "findOne", async (query: Record<string, unknown>) => {
            capturedQuery = query;
            return null;
        });

        await assert.rejects(
            () =>
                orderFulfillmentService.updateManagerOrderStatus(
                    makeActor(assignedStoreId),
                    assignedStoreId,
                    new ObjectId().toString(),
                    { nextStatus: "CONFIRMED" },
                ),
            (err: { statusCode?: number }) => err.statusCode === 404,
        );

        assert.equal(
            (capturedQuery?.storeId as ObjectId).toString(),
            assignedStoreId.toString(),
        );
    });

    it("requires codCollected: true on unpaid COD delivery and rejects invalid body", async () => {
        const storeId = new ObjectId();
        const order = makeOrder({
            storeId,
            paymentMethod: "COD",
            paymentStatus: "UNPAID",
            orderStatus: "OUT_FOR_DELIVERY",
        });

        mock.method(orderCollection, "findOne", async () => order);

        await assert.rejects(
            () =>
                orderFulfillmentService.updateManagerOrderStatus(
                    makeActor(storeId),
                    storeId,
                    order._id.toString(),
                    { nextStatus: "DELIVERED" },
                ),
            (err: { statusCode?: number }) => err.statusCode === 400,
        );

        const nextErrors: unknown[] = [];
        await OrderController.updateManagerOrderStatus(
            {
                params: { id: order._id.toString() },
                body: { nextStatus: "DELIVERED", codCollected: "yes" },
            } as never,
            {
                locals: {
                    user: { id: new ObjectId().toString(), role: "MANAGER" },
                    assignedStoreId: storeId,
                },
            } as never,
            (err) => nextErrors.push(err),
        );
        assert.equal((nextErrors[0] as { statusCode: number }).statusCode, 400);
    });

    it("atomically updates order and COD CHARGE payment in transaction", async () => {
        const storeId = new ObjectId();
        const order = makeOrder({
            storeId,
            paymentMethod: "COD",
            paymentStatus: "UNPAID",
            orderStatus: "OUT_FOR_DELIVERY",
        });
        const payment = {
            _id: new ObjectId(),
            orderId: order._id,
            checkoutId: order.checkoutId,
            orderNumber: order.orderNumber,
            customerId: order.customerId,
            storeId,
            provider: "COD" as const,
            type: "CHARGE" as const,
            status: "PENDING" as const,
            amountMinor: order.totalMinor,
            currency: "BDT" as const,
            transactionId: null as string | null,
            recordedAt: order.createdAt,
            updatedAt: order.updatedAt,
        };

        let txCommitted = false;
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
        mock.method(
            orderQueryService,
            "getScopedOrderDetail",
            async () =>
                ({
                    id: order._id.toString(),
                    orderStatus: order.orderStatus,
                    paymentStatus: order.paymentStatus,
                    paymentSummary: {
                        provider: payment.provider,
                        status: payment.status,
                        transactionId: payment.transactionId,
                    },
                }) as never,
        );

        const result = await orderFulfillmentService.updateManagerOrderStatus(
            makeActor(storeId),
            storeId,
            order._id.toString(),
            { nextStatus: "DELIVERED", codCollected: true },
        );

        assert.equal(txCommitted, true);
        assert.equal(result.orderStatus, "DELIVERED");
        assert.equal(result.paymentStatus, "PAID");
        assert.equal(result.paymentSummary?.status, "PAID");
        assert.equal(
            result.paymentSummary?.transactionId,
            `cod-${order.orderNumber}`,
        );
    });

    it("rolls back transaction when COD CHARGE payment is missing or inconsistent", async () => {
        const storeId = new ObjectId();
        const order = makeOrder({
            storeId,
            paymentMethod: "COD",
            paymentStatus: "UNPAID",
            orderStatus: "OUT_FOR_DELIVERY",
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
        mock.method(orderCollection, "updateOne", async () => ({ modifiedCount: 1 }));
        mock.method(paymentCollection, "findOne", async () => null);

        await assert.rejects(
            () =>
                orderFulfillmentService.updateManagerOrderStatus(
                    makeActor(storeId),
                    storeId,
                    order._id.toString(),
                    { nextStatus: "DELIVERED", codCollected: true },
                ),
            (err: { statusCode?: number }) => err.statusCode === 409,
        );
        assert.equal(rolledBack, true);
    });

    it("returns 409 on concurrent order modification", async () => {
        const storeId = new ObjectId();
        const order = makeOrder({
            storeId,
            orderStatus: "PENDING",
        });

        mock.method(orderCollection, "findOne", async () => order);
        mock.method(orderCollection, "updateOne", async () => ({ modifiedCount: 0 }));

        await assert.rejects(
            () =>
                orderFulfillmentService.updateManagerOrderStatus(
                    makeActor(storeId),
                    storeId,
                    order._id.toString(),
                    { nextStatus: "CONFIRMED" },
                ),
            (err: { statusCode?: number }) => err.statusCode === 409,
        );
    });

    it("blocks guest access with 401 on PATCH /api/v1/manager/orders/:id/status", async () => {
        const server = http.createServer(app);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address() as { port: number };
        const baseUrl = `http://127.0.0.1:${address.port}`;

        try {
            const response = await fetch(
                `${baseUrl}/api/v1/manager/orders/${new ObjectId().toString()}/status`,
                {
                    method: "PATCH",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ nextStatus: "CONFIRMED" }),
                },
            );
            assert.equal(response.status, 401);
        } finally {
            await new Promise<void>((resolve, reject) =>
                server.close((err) => (err ? reject(err) : resolve())),
            );
        }
    });
});
