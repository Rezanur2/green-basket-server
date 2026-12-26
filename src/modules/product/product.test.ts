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
const { client, disconnectFromMongoDB } = await import("../../config/db.ts");
const { categoryCollection } = await import("../category/category.model.ts");
const { storeCollection } = await import("../store/store.model.ts");
const { productCollection } = await import("./product.model.ts");
type ProductRecord = import("./product.model.ts").ProductRecord;

type PublicProductDoc = Omit<ProductRecord, "createdBy" | "isDeleted">;

function makeProduct(overrides: Partial<ProductRecord> = {}): ProductRecord {
    const now = new Date("2026-12-26T12:00:00.000Z");
    const priceMinor = overrides.priceMinor ?? 1000;
    const discountPriceMinor =
        overrides.discountPriceMinor !== undefined
            ? overrides.discountPriceMinor
            : null;

    return {
        _id: new ObjectId(),
        storeId: new ObjectId(),
        categoryId: new ObjectId(),
        createdBy: new ObjectId(),
        name: "Organic Spinach",
        description: "Fresh green spinach bunch",
        unit: "250g",
        imageUrl: "https://i.ibb.co/spinach.jpg",
        additionalImages: [],
        priceMinor,
        discountPriceMinor,
        effectivePriceMinor:
            overrides.effectivePriceMinor ?? discountPriceMinor ?? priceMinor,
        stock: 10,
        isDeleted: false,
        createdAt: now,
        updatedAt: now,
        ...overrides,
    };
}

function hasActiveDiscount(product: Pick<ProductRecord, "priceMinor" | "discountPriceMinor">) {
    return (
        typeof product.discountPriceMinor === "number" &&
        product.discountPriceMinor > 0 &&
        product.discountPriceMinor < product.priceMinor
    );
}

function matchesProductFilter(
    product: ProductRecord,
    filter: Record<string, unknown>,
): boolean {
    if (filter.isDeleted !== undefined && product.isDeleted !== filter.isDeleted) {
        return false;
    }

    const storeCond = filter.storeId as { $in?: ObjectId[] } | undefined;
    if (storeCond?.$in && !storeCond.$in.some((id) => id.equals(product.storeId))) {
        return false;
    }

    const catCond = filter.categoryId as { $in?: ObjectId[] } | undefined;
    if (catCond?.$in && !catCond.$in.some((id) => id.equals(product.categoryId))) {
        return false;
    }

    if (Array.isArray(filter.$or)) {
        const matched = filter.$or.some((clause: Record<string, RegExp>) => {
            if (clause.name instanceof RegExp) return clause.name.test(product.name);
            if (clause.description instanceof RegExp) {
                return clause.description.test(product.description);
            }
            return false;
        });
        if (!matched) return false;
    }

    const priceCond = filter.effectivePriceMinor as
        | { $gte?: number; $lte?: number }
        | undefined;
    if (priceCond) {
        if (priceCond.$gte !== undefined && product.effectivePriceMinor < priceCond.$gte) {
            return false;
        }
        if (priceCond.$lte !== undefined && product.effectivePriceMinor > priceCond.$lte) {
            return false;
        }
    }

    const stockCond = filter.stock as { $gt?: number } | undefined;
    if (stockCond?.$gt !== undefined && !(product.stock > stockCond.$gt)) {
        return false;
    }

    const discountCond = filter.discountPriceMinor as { $gt?: number } | undefined;
    if (discountCond?.$gt !== undefined) {
        if (
            typeof product.discountPriceMinor !== "number" ||
            !(product.discountPriceMinor > discountCond.$gt)
        ) {
            return false;
        }
    }

    if (filter.$expr && !hasActiveDiscount(product)) {
        return false;
    }

    return true;
}

function toPublicProjection(product: ProductRecord): PublicProductDoc {
    const { createdBy: _c, isDeleted: _d, ...rest } = product;
    return rest;
}

function mockCatalogCollections(
    stores: Array<{ _id: ObjectId; name: string; isActive: boolean }>,
    categories: Array<{ _id: ObjectId; name: string; isActive: boolean }>,
    products: ProductRecord[],
) {
    mock.method(
        storeCollection,
        "find",
        (filter: { isActive?: boolean; _id?: ObjectId }) => ({
            async toArray() {
                return stores.filter((store) => {
                    if (
                        filter.isActive !== undefined &&
                        store.isActive !== filter.isActive
                    ) {
                        return false;
                    }
                    if (filter._id && !store._id.equals(filter._id)) {
                        return false;
                    }
                    return true;
                });
            },
        }),
    );

    mock.method(
        categoryCollection,
        "find",
        (filter: { isActive?: boolean; _id?: ObjectId }) => ({
            async toArray() {
                return categories.filter((category) => {
                    if (
                        filter.isActive !== undefined &&
                        category.isActive !== filter.isActive
                    ) {
                        return false;
                    }
                    if (filter._id && !category._id.equals(filter._id)) {
                        return false;
                    }
                    return true;
                });
            },
        }),
    );

    mock.method(
        productCollection,
        "countDocuments",
        async (filter: Record<string, unknown>) =>
            products.filter((product) => matchesProductFilter(product, filter)).length,
    );

    mock.method(
        productCollection,
        "find",
        (filter: Record<string, unknown>) => {
            let sortSpec: Record<string, 1 | -1> = {};
            let skipCount = 0;
            let limitCount = products.length;

            return {
                sort(spec: Record<string, 1 | -1>) {
                    sortSpec = spec;
                    return this;
                },
                skip(value: number) {
                    skipCount = value;
                    return this;
                },
                limit(value: number) {
                    limitCount = value;
                    return this;
                },
                async toArray() {
                    const matched = products.filter((product) =>
                        matchesProductFilter(product, filter),
                    );
                    matched.sort((a, b) => {
                        for (const [key, dir] of Object.entries(sortSpec)) {
                            if (key === "effectivePriceMinor") {
                                const diff =
                                    a.effectivePriceMinor - b.effectivePriceMinor;
                                if (diff !== 0) return diff * dir;
                            } else if (key === "createdAt") {
                                const diff =
                                    a.createdAt.getTime() - b.createdAt.getTime();
                                if (diff !== 0) return diff * dir;
                            } else if (key === "_id") {
                                const cmp = a._id
                                    .toString()
                                    .localeCompare(b._id.toString());
                                if (cmp !== 0) return cmp * dir;
                            }
                        }
                        return 0;
                    });
                    return matched
                        .slice(skipCount, skipCount + limitCount)
                        .map(toPublicProjection);
                },
            };
        },
    );

    mock.method(
        productCollection,
        "aggregate",
        (pipeline: Array<Record<string, unknown>>) => ({
            async toArray() {
                const matchStage = pipeline.find((stage) => "$match" in stage);
                const skipStage = pipeline.find((stage) => "$skip" in stage);
                const limitStage = pipeline.find((stage) => "$limit" in stage);

                const filter = (matchStage?.$match ?? {}) as Record<
                    string,
                    unknown
                >;
                const skipCount =
                    typeof skipStage?.$skip === "number" ? skipStage.$skip : 0;
                const limitCount =
                    typeof limitStage?.$limit === "number"
                        ? limitStage.$limit
                        : products.length;

                const matched = products.filter((product) =>
                    matchesProductFilter(product, filter),
                );
                matched.sort((a, b) => {
                    const stockDiff =
                        Number(b.stock > 0) - Number(a.stock > 0);
                    if (stockDiff !== 0) return stockDiff;

                    const discountDiff =
                        Number(hasActiveDiscount(b)) -
                        Number(hasActiveDiscount(a));
                    if (discountDiff !== 0) return discountDiff;

                    const createdDiff =
                        b.createdAt.getTime() - a.createdAt.getTime();
                    if (createdDiff !== 0) return createdDiff;

                    return b._id.toString().localeCompare(a._id.toString());
                });

                return matched
                    .slice(skipCount, skipCount + limitCount)
                    .map(toPublicProjection);
            },
        }),
    );
}

async function sendGet(path: string, cookie?: string) {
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

describe("S10 Public Product Discovery & Protected Details (Mocked)", () => {
    after(async () => {
        await disconnectFromMongoDB();
    });

    afterEach(() => {
        mock.restoreAll();
    });

    beforeEach(() => {
        mock.method(client, "connect", async () => client);
    });

    it("returns 401 JSON when an unauthenticated guest requests product details", async () => {
        mock.method(auth.api, "getSession", async () => null);
        const productId = new ObjectId().toString();

        const res = await sendGet(`/api/v1/products/${productId}`);
        assert.equal(res.status, 401);
        assert.equal(res.body.success, false);
        assert.equal(res.body.message, "Unauthorized");
    });

    it("validates invalid query parameters, pagination bounds, and search length", async () => {
        for (const query of [
            "page=0",
            "page=-1",
            "page=1.5",
            "page=1e2",
            "page=0x10",
            "page=1&page=2",
            "page=99999",
            "limit=abc",
            "limit=0",
            "limit=10&limit=20",
            `search=${"a".repeat(101)}`,
            "search=a&search=b",
            "minPriceMinor=1e2",
            "minPriceMinor=-1",
            "minPriceMinor=500&maxPriceMinor=200",
            "inStock=maybe",
            "offers=maybe",
            "sort=invalid",
            "storeId=bad-id",
            "categoryId=bad-id",
        ]) {
            const res = await sendGet(`/api/v1/products?${query}`);
            assert.equal(res.status, 400, `Expected 400 for query: ${query}`);
        }
    });

    it("returns empty results with total: 0, totalPages: 1, offerCount: 0", async () => {
        mockCatalogCollections([], [], []);

        const res = await sendGet("/api/v1/products");
        assert.equal(res.status, 200);
        assert.deepEqual(res.body.data, []);
        assert.deepEqual(res.body.meta, {
            page: 1,
            limit: 12,
            total: 0,
            totalPages: 1,
            offerCount: 0,
        });
    });

    it("ranks featured products (in-stock + valid discount first, out-of-stock last) and enforces valid discounts", async () => {
        const storeId = new ObjectId();
        const categoryId = new ObjectId();

        const validOffer = makeProduct({
            name: "Valid Offer Apple",
            storeId,
            categoryId,
            priceMinor: 1000,
            discountPriceMinor: 750,
            effectivePriceMinor: 750,
            stock: 8,
            createdAt: new Date("2026-12-20T00:00:00.000Z"),
        });
        const invalidEqualDiscount = makeProduct({
            name: "Invalid Equal Discount Pear",
            storeId,
            categoryId,
            priceMinor: 1000,
            discountPriceMinor: 1000,
            effectivePriceMinor: 1000,
            stock: 8,
            createdAt: new Date("2026-12-25T00:00:00.000Z"),
        });
        const regularInStock = makeProduct({
            name: "Regular Mango",
            storeId,
            categoryId,
            priceMinor: 900,
            discountPriceMinor: null,
            effectivePriceMinor: 900,
            stock: 5,
            createdAt: new Date("2026-12-24T00:00:00.000Z"),
        });
        const outOfStockOffer = makeProduct({
            name: "Out of Stock Berry",
            storeId,
            categoryId,
            priceMinor: 1200,
            discountPriceMinor: 800,
            effectivePriceMinor: 800,
            stock: 0,
            createdAt: new Date("2026-12-26T00:00:00.000Z"),
        });

        mockCatalogCollections(
            [{ _id: storeId, name: "Fresh Mart", isActive: true }],
            [{ _id: categoryId, name: "Fruits", isActive: true }],
            [outOfStockOffer, regularInStock, invalidEqualDiscount, validOffer],
        );

        const featuredRes = await sendGet("/api/v1/products?sort=featured");
        assert.equal(featuredRes.status, 200);
        const featuredItems = featuredRes.body.data as Array<{
            id?: string;
            _id: string;
            name: string;
            storeName: string;
            categoryName: string;
        }>;
        assert.deepEqual(
            featuredItems.map((item) => item.name),
            [
                "Valid Offer Apple",
                "Invalid Equal Discount Pear",
                "Regular Mango",
                "Out of Stock Berry",
            ],
        );
        assert.deepEqual(featuredRes.body.meta, {
            page: 1,
            limit: 12,
            total: 4,
            totalPages: 1,
            offerCount: 2,
        });

        const offersRes = await sendGet("/api/v1/products?offers=true&limit=1&page=1");
        assert.equal(offersRes.status, 200);
        const offerItems = offersRes.body.data as Array<{ name: string }>;
        assert.equal(offerItems.length, 1);
        assert.equal(offerItems[0].name, "Valid Offer Apple");
        assert.deepEqual(offersRes.body.meta, {
            page: 1,
            limit: 1,
            total: 2,
            totalPages: 2,
            offerCount: 2,
        });
    });

    it("applies combined filters, effectivePriceMinor sorting, and deterministic pagination with zero overlap", async () => {
        const activeStoreId = new ObjectId();
        const inactiveStoreId = new ObjectId();
        const activeCatId = new ObjectId();

        const matchingProducts = Array.from({ length: 15 }, (_, index) =>
            makeProduct({
                _id: new ObjectId(
                    `6500000000000000000000${String(index + 10).padStart(2, "0")}`,
                ),
                storeId: activeStoreId,
                categoryId: activeCatId,
                name: `Organic Item ${index + 1}`,
                description: "Fresh organic harvest",
                priceMinor: 2000,
                discountPriceMinor: index < 5 ? 1000 + index * 50 : null,
                effectivePriceMinor:
                    index < 5 ? 1000 + index * 50 : 1300 + index * 20,
                stock: 10,
                createdAt: new Date(
                    Date.UTC(2026, 11, 1 + index, 12, 0, 0),
                ),
            }),
        );

        const inactiveStoreProduct = makeProduct({
            storeId: inactiveStoreId,
            categoryId: activeCatId,
            name: "Organic Hidden Store Item",
            effectivePriceMinor: 1100,
            stock: 10,
        });

        const outOfRangeProduct = makeProduct({
            storeId: activeStoreId,
            categoryId: activeCatId,
            name: "Organic Expensive Item",
            effectivePriceMinor: 5000,
            stock: 10,
        });

        mockCatalogCollections(
            [
                { _id: activeStoreId, name: "Green Mart", isActive: true },
                { _id: inactiveStoreId, name: "Closed Mart", isActive: false },
            ],
            [{ _id: activeCatId, name: "Vegetables", isActive: true }],
            [...matchingProducts, inactiveStoreProduct, outOfRangeProduct],
        );

        const baseQuery = `search=Organic&storeId=${activeStoreId.toString()}&categoryId=${activeCatId.toString()}&minPriceMinor=1000&maxPriceMinor=2000&inStock=true&sort=price_asc`;

        const page1 = await sendGet(`/api/v1/products?${baseQuery}&page=1`);
        const page2 = await sendGet(`/api/v1/products?${baseQuery}&page=2`);

        assert.equal(page1.status, 200);
        assert.equal(page2.status, 200);

        const page1Items = page1.body.data as Array<{
            _id: string;
            effectivePriceMinor: number;
            storeName: string;
            categoryName: string;
        }>;
        const page2Items = page2.body.data as Array<{
            _id: string;
            effectivePriceMinor: number;
        }>;

        assert.equal(page1Items.length, 12);
        assert.equal(page2Items.length, 3);
        assert.deepEqual(page1.body.meta, {
            page: 1,
            limit: 12,
            total: 15,
            totalPages: 2,
            offerCount: 5,
        });
        assert.deepEqual(page2.body.meta, {
            page: 2,
            limit: 12,
            total: 15,
            totalPages: 2,
            offerCount: 5,
        });

        const page1Ids = new Set(page1Items.map((item) => item._id));
        for (const item of page2Items) {
            assert.equal(page1Ids.has(item._id), false);
        }

        const combinedPrices = [...page1Items, ...page2Items].map(
            (item) => item.effectivePriceMinor,
        );
        const sortedPrices = [...combinedPrices].sort((a, b) => a - b);
        assert.deepEqual(combinedPrices, sortedPrices);
        assert.equal(page1Items[0].storeName, "Green Mart");
        assert.equal(page1Items[0].categoryName, "Vegetables");

        // Cap limit at 50
        const capped = await sendGet(`/api/v1/products?${baseQuery}&limit=100`);
        assert.equal(capped.status, 200);
        assert.equal((capped.body.meta as { limit: number }).limit, 50);
    });
});
