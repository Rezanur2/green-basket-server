import assert from "node:assert/strict";
import http from "node:http";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { ObjectId } from "mongodb";

process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/greenbasket_test";
process.env.MONGODB_DB_NAME = "greenbasket_test";
process.env.BETTER_AUTH_SECRET =
    process.env.BETTER_AUTH_SECRET || "test-secret-key-for-unit-tests-only";

const { default: app } = await import("../../app.ts");
const { auth } = await import("../../config/auth.ts");
const { client, db } = await import("../../config/db.ts");
const { categoryCollection } = await import("../category/category.model.ts");
const { productCollection } = await import("../product/product.model.ts");
const { storeCollection } = await import("../store/store.model.ts");
const { default: aiService } = await import("./ai.service.ts");
type ProductRecord = import("../product/product.model.ts").ProductRecord;

function mockProductCursor(rows: ProductRecord[]) {
    return {
        sort() {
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

async function postAssistant(body: unknown, cookie = "session=valid") {
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
        const response = await fetch(`http://127.0.0.1:${port}/api/v1/ai/assistant`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                ...(cookie ? { cookie } : {}),
            },
            body: JSON.stringify(body),
        });
        const json = (await response.json()) as Record<string, unknown>;
        return { status: response.status, body: json };
    } finally {
        await new Promise<void>((resolve, reject) =>
            server.close((err) => (err ? reject(err) : resolve())),
        );
    }
}

describe("S20 Gemini Grocery Assistant API", () => {
    const originalGeminiKey = process.env.GEMINI_API_KEY;

    afterEach(() => {
        mock.restoreAll();
        if (originalGeminiKey === undefined) {
            delete process.env.GEMINI_API_KEY;
        } else {
            process.env.GEMINI_API_KEY = originalGeminiKey;
        }
    });

    beforeEach(() => {
        mock.method(client, "connect", async () => client);
    });

    it("enforces customer-only access (401 guest, 403 manager/admin)", async () => {
        mockAuthRole(null);
        assert.equal((await postAssistant({ message: "Suggest rice" }, "")).status, 401);

        for (const role of ["MANAGER", "ADMIN"]) {
            mock.restoreAll();
            mockAuthRole(role);
            assert.equal((await postAssistant({ message: "Suggest rice" })).status, 403);
        }
    });

    it("validates message and history inputs (400) and missing API key (503)", async () => {
        mockAuthRole("CUSTOMER");
        for (const payload of [
            {},
            { message: "   " },
            { message: "a".repeat(1001) },
            { message: "Hello", history: "bad" },
            { message: "Hello", history: [{ role: "system", content: "hi" }] },
        ]) {
            assert.equal((await postAssistant(payload)).status, 400);
        }

        delete process.env.GEMINI_API_KEY;
        assert.equal((await postAssistant({ message: "Weekly vegetable list" })).status, 503);
    });

    it("grounds suggestions in active/in-stock catalog and drops fictional or invalid IDs", async () => {
        process.env.GEMINI_API_KEY = "test-gemini-key";
        const storeId = new ObjectId();
        const categoryId = new ObjectId();
        const validId = new ObjectId();
        const now = new Date("2026-12-26T12:00:00.000Z");

        const liveProduct: ProductRecord = {
            _id: validId,
            storeId,
            categoryId,
            createdBy: new ObjectId(),
            name: "Red Lentils",
            description: "High-protein masoor dal",
            unit: "1 kg",
            imageUrl: "https://i.ibb.co/abc/lentils.jpg",
            additionalImages: [],
            priceMinor: 16000,
            discountPriceMinor: 14500,
            effectivePriceMinor: 14500,
            stock: 12,
            isDeleted: false,
            createdAt: now,
            updatedAt: now,
        };

        let capturedProductFilter: Record<string, unknown> = {};
        mock.method(storeCollection, "find", () => ({
            async toArray() {
                return [{ _id: storeId, name: "Fresh Mart" }];
            },
        }));
        mock.method(categoryCollection, "find", () => ({
            async toArray() {
                return [{ _id: categoryId, name: "Pulses" }];
            },
        }));
        mock.method(productCollection, "find", (filter: Record<string, unknown>) => {
            if (!("$or" in filter)) {
                capturedProductFilter = filter;
            }
            return mockProductCursor([liveProduct]);
        });

        mock.method(globalThis, "fetch", async () =>
            new Response(
                JSON.stringify({
                    candidates: [
                        {
                            content: {
                                parts: [
                                    {
                                        text: JSON.stringify({
                                            reply: "Try Red Lentils (1 kg) as a healthy protein option.",
                                            productIds: [
                                                validId.toString(),
                                                validId.toString(), // duplicate
                                                new ObjectId().toString(), // fictional/unavailable
                                                "not-an-object-id",
                                            ],
                                        }),
                                    },
                                ],
                            },
                        },
                    ],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
            ),
        );

        const result = await aiService.askGroceryAssistant({
            message: "Suggest protein alternatives for dinner",
            history: [{ role: "user", content: "Hi" }],
        });

        assert.equal(capturedProductFilter.isDeleted, false);
        assert.deepEqual(capturedProductFilter.stock, { $gt: 0 });
        assert.equal(result.reply, "Try Red Lentils (1 kg) as a healthy protein option.");
        assert.equal(result.suggestedProducts.length, 1);
        assert.equal(result.suggestedProducts[0]?.id, validId.toString());
        assert.equal(result.suggestedProducts[0]?.effectivePriceMinor, 14500);
        assert.equal(result.suggestedProducts[0]?.storeName, "Fresh Mart");
        assert.equal(result.suggestedProducts[0]?.categoryName, "Pulses");
    });

    it("handles empty catalog, 429 quota limits, timeouts (504), and upstream failures (502)", async () => {
        process.env.GEMINI_API_KEY = "test-gemini-key";
        mock.method(storeCollection, "find", () => ({ async toArray() { return []; } }));
        mock.method(categoryCollection, "find", () => ({ async toArray() { return []; } }));

        // 429 quota limit
        mock.method(globalThis, "fetch", async () => new Response("rate limit", { status: 429 }));
        await assert.rejects(
            () => aiService.askGroceryAssistant({ message: "Suggest dinner" }),
            (err: { statusCode?: number }) => err.statusCode === 429,
        );

        // Timeout -> 504
        mock.restoreAll();
        process.env.GEMINI_API_KEY = "test-gemini-key";
        mock.method(storeCollection, "find", () => ({ async toArray() { return []; } }));
        mock.method(categoryCollection, "find", () => ({ async toArray() { return []; } }));
        mock.method(globalThis, "fetch", async () => {
            const err = new Error("Aborted");
            err.name = "TimeoutError";
            throw err;
        });
        await assert.rejects(
            () => aiService.askGroceryAssistant({ message: "Suggest dinner" }),
            (err: { statusCode?: number }) => err.statusCode === 504,
        );

        // Upstream 500 -> 502
        mock.restoreAll();
        process.env.GEMINI_API_KEY = "test-gemini-key";
        mock.method(storeCollection, "find", () => ({ async toArray() { return []; } }));
        mock.method(categoryCollection, "find", () => ({ async toArray() { return []; } }));
        mock.method(globalThis, "fetch", async () => new Response("error", { status: 500 }));
        await assert.rejects(
            () => aiService.askGroceryAssistant({ message: "Suggest dinner" }),
            (err: { statusCode?: number }) => err.statusCode === 502,
        );
    });

    it("rejects malformed Gemini JSON or invalid structure (502) and supports empty catalog (200)", async () => {
        process.env.GEMINI_API_KEY = "test-gemini-key";
        mock.method(storeCollection, "find", () => ({ async toArray() { return []; } }));
        mock.method(categoryCollection, "find", () => ({ async toArray() { return []; } }));

        for (const badText of [
            "plain text not json",
            JSON.stringify({ reply: 123, productIds: [] }),
            JSON.stringify({ reply: "   ", productIds: [] }),
            JSON.stringify({ reply: "Valid", productIds: "not-an-array" }),
            JSON.stringify({ reply: "Valid", productIds: [123] }),
        ]) {
            mock.method(globalThis, "fetch", async () =>
                new Response(
                    JSON.stringify({
                        candidates: [{ content: { parts: [{ text: badText }] } }],
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                ),
            );
            await assert.rejects(
                () => aiService.askGroceryAssistant({ message: "Suggest dinner" }),
                (err: { statusCode?: number }) => err.statusCode === 502,
            );
        }

        // Empty catalog with valid Gemini JSON -> 200 and suggestedProducts: []
        mock.method(globalThis, "fetch", async () =>
            new Response(
                JSON.stringify({
                    candidates: [
                        {
                            content: {
                                parts: [
                                    {
                                        text: JSON.stringify({
                                            reply: "No matching items are shown in the available catalog right now.",
                                            productIds: [new ObjectId().toString()],
                                        }),
                                    },
                                ],
                            },
                        },
                    ],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
            ),
        );

        const emptyResult = await aiService.askGroceryAssistant({
            message: "Weekly shopping list",
        });
        assert.equal(
            emptyResult.reply,
            "No matching items are shown in the available catalog right now.",
        );
        assert.deepEqual(emptyResult.suggestedProducts, []);
    });
});
