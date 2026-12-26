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
const { storeCollection } = await import("../store/store.model.ts");
const { productCollection } = await import("./product.model.ts");
const { default: productService } = await import("./product.service.ts");
type ProductRecord = import("./product.model.ts").ProductRecord;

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

describe("S17.2 Admin Cross-Store Product Monitoring API", () => {
    after(async () => {
        await disconnectFromMongoDB();
    });

    afterEach(() => {
        mock.restoreAll();
    });

    beforeEach(() => {
        mock.method(client, "connect", async () => client);
    });

    it("enforces admin-only access (401 guest, 403 customer/manager, 200 admin) and empty results", async () => {
        mockAuthRole(null);
        assert.equal((await sendRequest("/api/v1/admin/products", "")).status, 401);

        for (const role of ["CUSTOMER", "MANAGER"]) {
            mock.restoreAll();
            mock.method(client, "connect", async () => client);
            mockAuthRole(role);
            assert.equal((await sendRequest("/api/v1/admin/products")).status, 403);
        }

        mock.restoreAll();
        mock.method(client, "connect", async () => client);
        mockAuthRole("ADMIN");
        mock.method(productCollection, "find", () => mockCursor([]));
        mock.method(productCollection, "countDocuments", async () => 0);

        const res = await sendRequest("/api/v1/admin/products");
        assert.equal(res.status, 200);
        assert.deepEqual(res.body.data, []);
        assert.deepEqual(res.body.meta, { page: 1, limit: 12, total: 0, totalPages: 1 });
    });

    it("validates invalid query parameters, pagination formats, duplicate params, and search length", async () => {
        mockAuthRole("ADMIN");
        for (const query of [
            "storeId=bad-id",
            "categoryId=bad-id",
            "isDeleted=maybe",
            "stockState=INVALID",
            "page=0",
            "page=-1",
            "page=1.5",
            "page=1e2",
            "page=0x10",
            "page=1&page=2",
            "limit=abc",
            "limit=1e1",
            "limit=0x10",
            "limit=2.5",
            "limit=10&limit=20",
            "search=a&search=b",
            `search=${"a".repeat(101)}`,
        ]) {
            assert.equal(
                (await sendRequest(`/api/v1/admin/products?${query}`)).status,
                400,
                `Expected 400 for query: ${query}`,
            );
        }

        // Valid pagination & max limit cap (100 -> 50)
        mock.method(productCollection, "find", () => mockCursor([]));
        mock.method(productCollection, "countDocuments", async () => 0);

        const validRes = await sendRequest("/api/v1/admin/products?page=2&limit=25");
        assert.equal(validRes.status, 200);
        assert.deepEqual(validRes.body.meta, { page: 2, limit: 25, total: 0, totalPages: 1 });

        const cappedRes = await sendRequest("/api/v1/admin/products?page=1&limit=100");
        assert.equal(cappedRes.status, 200);
        assert.deepEqual(cappedRes.body.meta, { page: 1, limit: 50, total: 0, totalPages: 1 });
    });

    it("returns cross-store products including soft-deleted items and inactive stores/categories", async () => {
        const storeA = new ObjectId();
        const storeB = new ObjectId();
        const catA = new ObjectId();
        const catB = new ObjectId();
        const creator = new ObjectId();
        const now = new Date("2026-12-26T12:00:00.000Z");

        const items: ProductRecord[] = [
            {
                _id: new ObjectId(),
                storeId: storeA,
                categoryId: catA,
                createdBy: creator,
                name: "Organic Rice",
                description: "Fresh rice",
                unit: "5 kg",
                imageUrl: "https://i.ibb.co/abc/rice.jpg",
                additionalImages: [],
                priceMinor: 45000,
                discountPriceMinor: 40000,
                effectivePriceMinor: 40000,
                stock: 3,
                isDeleted: false,
                createdAt: now,
                updatedAt: now,
            },
            {
                _id: new ObjectId(),
                storeId: storeB,
                categoryId: catB,
                createdBy: creator,
                name: "Old Honey",
                description: "Archived item",
                unit: "500 g",
                imageUrl: "https://i.ibb.co/abc/honey.jpg",
                additionalImages: [],
                priceMinor: 30000,
                discountPriceMinor: null,
                effectivePriceMinor: 30000,
                stock: 0,
                isDeleted: true,
                createdAt: now,
                updatedAt: now,
            },
        ];

        let capturedFilter: Record<string, unknown> = {};
        mock.method(productCollection, "find", (filter: Record<string, unknown>) => {
            capturedFilter = filter;
            return mockCursor(items);
        });
        mock.method(productCollection, "countDocuments", async () => 2);
        mock.method(storeCollection, "find", () => ({
            async toArray() {
                return [
                    { _id: storeA, name: "Store A", isActive: true },
                    { _id: storeB, name: "Inactive Store B", isActive: false },
                ];
            },
        }));
        mock.method(categoryCollection, "find", () => ({
            async toArray() {
                return [
                    { _id: catA, name: "Grains", isActive: true },
                    { _id: catB, name: "Archived Cat", isActive: false },
                ];
            },
        }));

        const result = await productService.loadAdminProducts({
            page: 1,
            limit: 12,
        });

        // No default isDeleted=false filter
        assert.deepEqual(capturedFilter, {});
        assert.equal(result.products.length, 2);
        assert.equal(result.products[0]?.availability, "LOW_STOCK");
        assert.equal(result.products[0]?.storeIsActive, true);
        assert.equal(result.products[1]?.isDeleted, true);
        assert.equal(result.products[1]?.storeName, "Inactive Store B");
        assert.equal(result.products[1]?.storeIsActive, false);
        assert.equal(result.products[1]?.categoryName, "Archived Cat");
        assert.equal(result.products[1]?.categoryIsActive, false);
        assert.equal(result.products[1]?.availability, "OUT_OF_STOCK");
        assert.equal(result.products[0]?.effectivePriceMinor, 40000);
    });

    it("applies combined filters, escaped global search, deterministic sort, and pagination", async () => {
        const storeId = new ObjectId();
        const categoryId = new ObjectId();
        let capturedFindFilter: Record<string, unknown> = {};
        let capturedCountFilter: Record<string, unknown> = {};
        let capturedSort: Record<string, number> = {};
        let capturedSkip = -1;
        let capturedLimit = -1;

        mock.method(productCollection, "find", (filter: Record<string, unknown>) => {
            capturedFindFilter = filter;
            return {
                sort(spec: Record<string, number>) {
                    capturedSort = spec;
                    return this;
                },
                skip(val: number) {
                    capturedSkip = val;
                    return this;
                },
                limit(val: number) {
                    capturedLimit = val;
                    return this;
                },
                async toArray() {
                    return [];
                },
            };
        });
        mock.method(productCollection, "countDocuments", async (filter: Record<string, unknown>) => {
            capturedCountFilter = filter;
            return 15;
        });

        const result = await productService.loadAdminProducts({
            storeId: storeId.toString(),
            categoryId: categoryId.toString(),
            isDeleted: true,
            stockState: "LOW_STOCK",
            search: "  apple.(1)+  ",
            page: 2,
            limit: 10,
        });

        assert.deepEqual(capturedFindFilter, capturedCountFilter);
        assert.equal((capturedFindFilter.storeId as ObjectId).toString(), storeId.toString());
        assert.equal((capturedFindFilter.categoryId as ObjectId).toString(), categoryId.toString());
        assert.equal(capturedFindFilter.isDeleted, true);
        assert.deepEqual(capturedFindFilter.stock, { $gte: 1, $lte: 5 });
        const or = capturedFindFilter.$or as Array<Record<string, unknown>>;
        assert.equal((or[0]?.name as RegExp).source, "apple\\.\\(1\\)\\+");
        assert.equal((or[0]?.name as RegExp).flags, "i");
        assert.deepEqual(capturedSort, { createdAt: -1, _id: -1 });
        assert.equal(capturedSkip, 10);
        assert.equal(capturedLimit, 10);
        assert.deepEqual(result.meta, {
            page: 2,
            limit: 10,
            total: 15,
            totalPages: 2,
        });
    });
});
