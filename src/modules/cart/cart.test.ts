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
const { categoryCollection } = await import("../category/category.model.ts");
const { productCollection } = await import("../product/product.model.ts");
const { storeCollection } = await import("../store/store.model.ts");
const { cartCollection } = await import("./cart.model.ts");
const { default: cartService } = await import("./cart.service.ts");

function mockCursor<T>(rows: T[]) {
    return {
        async toArray() {
            return rows;
        },
    };
}

function mockCustomerRole(role: "CUSTOMER" | "MANAGER" | "ADMIN" | null) {
    mock.method(client, "connect", async () => client);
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

async function sendCartRequest(path: string, method = "GET", body?: unknown) {
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    try {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, {
            method,
            headers: {
                connection: "close",
                cookie: "session=valid",
                ...(body !== undefined ? { "content-type": "application/json" } : {}),
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        await res.body?.cancel();
        return res.status;
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
            server.close((err) => (err ? reject(err) : resolve())),
        );
    }
}

describe("S12 Persistent Multi-Store Cart & Server Repricing", () => {
    after(async () => {
        await disconnectFromMongoDB();
    });

    afterEach(() => {
        mock.restoreAll();
    });

    beforeEach(() => {
        mock.method(client, "connect", async () => client);
    });

    it("enforces customer-only access on /api/v1/cart endpoints", async () => {
        mockCustomerRole(null);
        assert.equal(await sendCartRequest("/api/v1/cart"), 401);

        for (const role of ["MANAGER", "ADMIN"] as const) {
            mock.restoreAll();
            mockCustomerRole(role);
            assert.equal(await sendCartRequest("/api/v1/cart"), 403);
            assert.equal(
                await sendCartRequest("/api/v1/cart/items", "POST", {
                    productId: new ObjectId().toString(),
                    qty: 1,
                }),
                403,
            );
        }
    });

    it("hydrates multi-store cart with authoritative pricing and warnings for unavailable/low-stock items", async () => {
        const customerId = new ObjectId();
        const storeA = new ObjectId();
        const storeB = new ObjectId();
        const catId = new ObjectId();
        const prodA = new ObjectId();
        const prodB = new ObjectId();
        const prodDeleted = new ObjectId();
        const now = new Date();

        mock.method(cartCollection, "findOne", async () => ({
            _id: new ObjectId(),
            customerId,
            storeId: storeA, // legacy field should be ignored
            items: [
                { productId: prodA, qty: 2, addedAt: now },
                { productId: prodB, qty: 3, addedAt: now },
                { productId: prodDeleted, qty: 1, addedAt: now },
            ],
            checkoutVersion: 0,
            updatedAt: now,
        }));

        mock.method(productCollection, "find", () =>
            mockCursor([
                {
                    _id: prodA,
                    storeId: storeA,
                    categoryId: catId,
                    name: "Apples",
                    imageUrl: "https://i.ibb.co/a.jpg",
                    unit: "1 kg",
                    priceMinor: 20000,
                    discountPriceMinor: 15000,
                    effectivePriceMinor: 15000,
                    stock: 5,
                    isDeleted: false,
                },
                {
                    _id: prodB,
                    storeId: storeB,
                    categoryId: catId,
                    name: "Rice",
                    imageUrl: "https://i.ibb.co/b.jpg",
                    unit: "5 kg",
                    priceMinor: 50000,
                    discountPriceMinor: null,
                    effectivePriceMinor: 50000,
                    stock: 2, // less than cart qty 3 -> INSUFFICIENT_STOCK warning
                    isDeleted: false,
                },
                {
                    _id: prodDeleted,
                    storeId: storeA,
                    categoryId: catId,
                    name: "Old Milk",
                    imageUrl: "https://i.ibb.co/c.jpg",
                    unit: "1 L",
                    priceMinor: 10000,
                    discountPriceMinor: null,
                    effectivePriceMinor: 10000,
                    stock: 10,
                    isDeleted: true, // soft deleted -> UNAVAILABLE warning
                },
            ]),
        );

        mock.method(storeCollection, "find", () =>
            mockCursor([
                { _id: storeA, name: "Store A", isActive: true },
                { _id: storeB, name: "Store B", isActive: true },
            ]),
        );
        mock.method(categoryCollection, "find", () =>
            mockCursor([{ _id: catId, isActive: true }]),
        );

        const cart = await cartService.loadCustomerCart(customerId.toString());
        assert.equal(cart.items.length, 3);
        assert.equal(cart.totalQty, 6);
        assert.equal(cart.subtotalMinor, 2 * 15000 + 3 * 50000 + 10000);
        assert.equal(cart.discountMinor, 2 * 5000);
        assert.equal(cart.totalMinor, cart.subtotalMinor);
        assert.equal(cart.items[0]?.storeName, "Store A");
        assert.equal(cart.items[1]?.storeName, "Store B");
        assert.deepEqual(
            cart.warnings.map((w) => w.code),
            ["INSUFFICIENT_STOCK", "UNAVAILABLE"],
        );
    });

    it("merges repeat add quantities, enforces stock limits (409), and preserves addedAt on qty update", async () => {
        const customerId = new ObjectId();
        const storeId = new ObjectId();
        const categoryId = new ObjectId();
        const productId = new ObjectId();
        const originalAddedAt = new Date("2026-12-20T00:00:00.000Z");

        let storedCart = {
            _id: new ObjectId(),
            customerId,
            items: [{ productId, qty: 2, addedAt: originalAddedAt }],
            checkoutVersion: 0,
            updatedAt: new Date(),
        };

        mock.method(client, "startSession", () => ({
            async withTransaction(fn: () => Promise<unknown>) {
                return fn();
            },
            async endSession() {},
        }));
        mock.method(productCollection, "findOne", async () => ({
            _id: productId,
            storeId,
            categoryId,
            name: "Honey",
            imageUrl: "https://i.ibb.co/h.jpg",
            unit: "500 g",
            priceMinor: 30000,
            discountPriceMinor: null,
            effectivePriceMinor: 30000,
            stock: 4,
            isDeleted: false,
        }));
        mock.method(storeCollection, "findOne", async () => ({ _id: storeId, isActive: true }));
        mock.method(categoryCollection, "findOne", async () => ({ _id: categoryId, isActive: true }));
        mock.method(cartCollection, "findOneAndUpdate", async (_filter: unknown, update: Record<string, unknown>) => {
            if ("$pull" in update) {
                storedCart = { ...storedCart, items: [] };
            }
            if ("$set" in update) {
                const setObj = update.$set as { items?: typeof storedCart.items; updatedAt: Date };
                storedCart = {
                    ...storedCart,
                    ...(setObj.items !== undefined ? { items: setObj.items } : {}),
                    updatedAt: setObj.updatedAt,
                };
            }
            return storedCart;
        });
        mock.method(cartCollection, "updateOne", async (_filter: unknown, update: Record<string, unknown>) => {
            if ("$pull" in update) {
                storedCart = { ...storedCart, items: [] };
            }
            if ("$set" in update) {
                const setObj = update.$set as { items?: typeof storedCart.items; updatedAt: Date };
                storedCart = {
                    ...storedCart,
                    ...(setObj.items !== undefined ? { items: setObj.items } : {}),
                    updatedAt: setObj.updatedAt,
                };
            }
            return { acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0, upsertedId: null };
        });
        mock.method(cartCollection, "findOne", async () => storedCart);
        mock.method(productCollection, "find", () => mockCursor([]));
        mock.method(storeCollection, "find", () => mockCursor([]));
        mock.method(categoryCollection, "find", () => mockCursor([]));

        // Exceeds stock (2 + 3 = 5 > 4) -> 409
        await assert.rejects(
            () => cartService.addCartItem(customerId.toString(), { productId: productId.toString(), qty: 3 }),
            (err: { statusCode?: number }) => err.statusCode === 409,
        );

        // Merge within stock (2 + 2 = 4 <= 4) preserves originalAddedAt
        await cartService.addCartItem(customerId.toString(), { productId: productId.toString(), qty: 2 });
        assert.equal(storedCart.items.length, 1);
        assert.equal(storedCart.items[0]?.qty, 4);
        assert.equal(storedCart.items[0]?.addedAt.getTime(), originalAddedAt.getTime());

        // Remove last item -> items: []
        await cartService.removeCartItem(customerId.toString(), productId.toString());
        assert.deepEqual(storedCart.items, []);
    });
});
