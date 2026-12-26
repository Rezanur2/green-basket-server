import assert from "node:assert/strict";
import http from "node:http";
import { after, afterEach, beforeEach, describe, it, mock } from "node:test";
import { MongoServerError, ObjectId } from "mongodb";

process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/greenbasket_test";
process.env.MONGODB_DB_NAME = "greenbasket_test";
process.env.BETTER_AUTH_SECRET =
    process.env.BETTER_AUTH_SECRET || "test-secret-key-for-unit-tests-only";

const { default: app } = await import("../../app.ts");
const { auth } = await import("../../config/auth.ts");
const { client, db, disconnectFromMongoDB } = await import("../../config/db.ts");
const { categoryCollection } = await import("../category/category.model.ts");
const { default: categoryService } = await import("../category/category.service.ts");
const { storeCollection } = await import("./store.model.ts");
const { default: storeService } = await import("./store.service.ts");

function mockRole(role: "CUSTOMER" | "MANAGER" | "ADMIN" | null) {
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

async function sendReq(path: string, method = "GET", body?: unknown) {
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

describe("S07-S08 Store & Category Validation and Uniqueness", () => {
    after(async () => {
        await disconnectFromMongoDB();
    });

    afterEach(() => {
        mock.restoreAll();
    });

    beforeEach(() => {
        mock.method(client, "connect", async () => client);
    });

    it("enforces admin-only access on /api/v1/admin/stores and /api/v1/admin/categories", async () => {
        mockRole(null);
        assert.equal(await sendReq("/api/v1/admin/stores"), 401);
        assert.equal(await sendReq("/api/v1/admin/categories"), 401);

        for (const role of ["CUSTOMER", "MANAGER"] as const) {
            mock.restoreAll();
            mockRole(role);
            assert.equal(await sendReq("/api/v1/admin/stores"), 403);
            assert.equal(await sendReq("/api/v1/admin/stores", "POST", { name: "S" }), 403);
            assert.equal(await sendReq("/api/v1/admin/categories"), 403);
            assert.equal(await sendReq("/api/v1/admin/categories", "POST", { name: "C" }), 403);
        }
    });

    it("generates unique store slugs, retries on 11000 collision, and updates store active status", async () => {
        const adminId = new ObjectId().toString();
        let insertAttempts = 0;

        mock.method(storeCollection, "findOne", async () => null);
        mock.method(storeCollection, "insertOne", async (doc: Record<string, unknown>) => {
            insertAttempts += 1;
            if (insertAttempts === 1) {
                throw new MongoServerError({ code: 11000, message: "E11000 duplicate slug" });
            }
            return { insertedId: new ObjectId(), acknowledged: true, ...doc };
        });

        const created = await storeService.createStore(
            {
                name: "Fresh Basket Market",
                logoUrl: "",
                description: "Local produce",
                address: "Dhaka",
                phone: "01700000000",
            },
            adminId,
        );
        assert.equal(insertAttempts, 2);
        assert.equal(created.slug, "fresh-basket-market");
        assert.equal(created.isActive, true);

        const storeId = new ObjectId();
        mock.method(storeCollection, "findOneAndUpdate", async () => ({
            _id: storeId,
            name: "Fresh Basket Market",
            slug: "fresh-basket-market",
            logoUrl: "",
            description: "Local produce",
            address: "Dhaka",
            phone: "01700000000",
            isActive: false,
            createdBy: new ObjectId(adminId),
            createdAt: new Date(),
            updatedAt: new Date(),
        }));

        const deactivated = await storeService.updateStore(storeId.toString(), {
            isActive: false,
        });
        assert.equal(deactivated.isActive, false);
    });

    it("rejects duplicate category names/slugs with 409 (case-insensitive collation collision)", async () => {
        mock.method(categoryCollection, "insertOne", async () => {
            throw new MongoServerError({ code: 11000, message: "E11000 duplicate key" });
        });

        await assert.rejects(
            () => categoryService.createCategory("Organic Fruits"),
            (err: { statusCode?: number }) => err.statusCode === 409,
        );

        mock.method(categoryCollection, "findOneAndUpdate", async () => {
            throw new MongoServerError({ code: 11000, message: "E11000 duplicate key" });
        });

        await assert.rejects(
            () => categoryService.updateCategory(new ObjectId().toString(), { name: "organic fruits" }),
            (err: { statusCode?: number }) => err.statusCode === 409,
        );
    });

    it("blocks deleting a referenced category with 409 and deletes unused categories transactionally", async () => {
        const categoryId = new ObjectId();

        mock.method(client, "startSession", () => ({
            async withTransaction(fn: () => Promise<void>) {
                return fn();
            },
            async endSession() {},
        }));

        // Referenced by a product -> 409
        mock.method(db, "collection", () => ({
            async findOne() {
                return { _id: new ObjectId() };
            },
        }));

        await assert.rejects(
            () => categoryService.deleteCategory(categoryId.toString()),
            (err: { statusCode?: number }) => err.statusCode === 409,
        );

        // Unused category -> succeeds
        mock.restoreAll();
        mock.method(client, "startSession", () => ({
            async withTransaction(fn: () => Promise<void>) {
                return fn();
            },
            async endSession() {},
        }));
        mock.method(db, "collection", () => ({
            async findOne() {
                return null;
            },
        }));
        let deletedFilter: Record<string, unknown> | null = null;
        mock.method(categoryCollection, "deleteOne", async (filter: Record<string, unknown>) => {
            deletedFilter = filter;
            return { acknowledged: true, deletedCount: 1 };
        });

        await categoryService.deleteCategory(categoryId.toString());
        assert.equal((deletedFilter as { _id: ObjectId } | null)?._id.toString(), categoryId.toString());
    });
});
