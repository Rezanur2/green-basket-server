import { ObjectId, type Filter } from "mongodb";
import { categoryCollection } from "../category/category.model.ts";
import {
    productCollection,
    type ProductRecord,
} from "../product/product.model.ts";
import { storeCollection } from "../store/store.model.ts";

const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
const GEMINI_TIMEOUT_MS = 15000;
const MAX_MESSAGE_LENGTH = 1000;
const MAX_HISTORY_TURNS = 10;
const MAX_GROUNDED_PRODUCTS = 30;
const MAX_SUGGESTED_PRODUCTS = 6;

const STOP_WORDS = new Set([
    "a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "for",
    "from", "get", "have", "how", "i", "in", "is", "it", "list", "me", "meal",
    "my", "need", "of", "on", "or", "please", "some", "suggest", "tell", "the",
    "to", "want", "weekly", "what", "which", "with", "you", "your",
]);

export class AiServiceError extends Error {
    statusCode: number;

    constructor(statusCode: number, message: string) {
        super(message);
        this.statusCode = statusCode;
    }
}

export interface AiChatTurn {
    role: "user" | "assistant";
    content: string;
}

export interface AiSuggestedProduct {
    id: string;
    name: string;
    unit: string;
    imageUrl: string;
    priceMinor: number;
    discountPriceMinor: number | null;
    effectivePriceMinor: number;
    stock: number;
    storeId: string;
    storeName: string;
    categoryId: string;
    categoryName: string;
}

export interface AiAssistantResponse {
    reply: string;
    suggestedProducts: AiSuggestedProduct[];
}

function escapeRegex(value: string) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractKeywords(message: string): string[] {
    return Array.from(
        new Set(
            message
                .toLowerCase()
                .split(/[^a-z0-9]+/)
                .filter((token) => token.length >= 2 && !STOP_WORDS.has(token)),
        ),
    ).slice(0, 8);
}

function parseAssistantInput(payload: unknown): {
    message: string;
    history: AiChatTurn[];
} {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new AiServiceError(400, "Invalid request body.");
    }

    const input = payload as Record<string, unknown>;
    if (typeof input.message !== "string") {
        throw new AiServiceError(400, "Message is required.");
    }

    const message = input.message.trim();
    if (!message || message.length > MAX_MESSAGE_LENGTH) {
        throw new AiServiceError(
            400,
            `Message must be between 1 and ${MAX_MESSAGE_LENGTH} characters.`,
        );
    }

    const history: AiChatTurn[] = [];
    if (input.history !== undefined) {
        if (!Array.isArray(input.history)) {
            throw new AiServiceError(400, "History must be an array.");
        }
        const recentTurns = input.history.slice(-MAX_HISTORY_TURNS);
        for (const turn of recentTurns) {
            if (!turn || typeof turn !== "object" || Array.isArray(turn)) {
                throw new AiServiceError(400, "Invalid history entry.");
            }
            const entry = turn as Record<string, unknown>;
            if (entry.role !== "user" && entry.role !== "assistant") {
                throw new AiServiceError(
                    400,
                    "History role must be 'user' or 'assistant'.",
                );
            }
            if (typeof entry.content !== "string" || !entry.content.trim()) {
                throw new AiServiceError(
                    400,
                    "History content must be a non-empty string.",
                );
            }
            history.push({
                role: entry.role,
                content: entry.content.trim().slice(0, MAX_MESSAGE_LENGTH),
            });
        }
    }

    return { message, history };
}

async function loadGroundedCatalog(
    message: string,
): Promise<{
    grounded: AiSuggestedProduct[];
    byId: Map<string, AiSuggestedProduct>;
}> {
    const [activeStores, activeCategories] = await Promise.all([
        storeCollection
            .find({ isActive: true }, { projection: { name: 1 } })
            .toArray(),
        categoryCollection
            .find({ isActive: true }, { projection: { name: 1 } })
            .toArray(),
    ]);

    if (activeStores.length === 0 || activeCategories.length === 0) {
        return { grounded: [], byId: new Map() };
    }

    const storeMap = new Map<string, string>();
    const activeStoreIds: ObjectId[] = [];
    for (const store of activeStores) {
        storeMap.set(store._id.toString(), store.name);
        activeStoreIds.push(store._id);
    }

    const categoryMap = new Map<string, string>();
    const activeCategoryIds: ObjectId[] = [];
    for (const category of activeCategories) {
        categoryMap.set(category._id.toString(), category.name);
        activeCategoryIds.push(category._id);
    }

    const baseFilter: Filter<Omit<ProductRecord, "_id">> = {
        isDeleted: false,
        stock: { $gt: 0 },
        storeId: { $in: activeStoreIds },
        categoryId: { $in: activeCategoryIds },
    };

    const keywords = extractKeywords(message);
    let matchedProducts: ProductRecord[] = [];

    if (keywords.length > 0) {
        const pattern = new RegExp(keywords.map(escapeRegex).join("|"), "i");
        const matchedCategoryIds = activeCategories
            .filter((cat) => pattern.test(cat.name))
            .map((cat) => cat._id);

        const orConditions: Filter<Omit<ProductRecord, "_id">>[] = [
            { name: pattern },
            { description: pattern },
        ];
        if (matchedCategoryIds.length > 0) {
            orConditions.push({ categoryId: { $in: matchedCategoryIds } });
        }

        matchedProducts = (await productCollection
            .find({ ...baseFilter, $or: orConditions })
            .sort({ stock: -1, createdAt: -1 })
            .limit(MAX_GROUNDED_PRODUCTS)
            .toArray()) as ProductRecord[];
    }

    const seenIds = new Set(matchedProducts.map((p) => p._id.toString()));
    let fillerProducts: ProductRecord[] = [];
    if (matchedProducts.length < MAX_GROUNDED_PRODUCTS) {
        fillerProducts = (await productCollection
            .find(baseFilter)
            .sort({ discountPriceMinor: -1, createdAt: -1 })
            .limit(MAX_GROUNDED_PRODUCTS - matchedProducts.length)
            .toArray()) as ProductRecord[];
    }

    const combined: ProductRecord[] = [...matchedProducts];
    for (const product of fillerProducts) {
        if (!seenIds.has(product._id.toString())) {
            seenIds.add(product._id.toString());
            combined.push(product);
        }
    }

    const byId = new Map<string, AiSuggestedProduct>();
    const grounded: AiSuggestedProduct[] = combined.map((product) => {
        const item: AiSuggestedProduct = {
            id: product._id.toString(),
            name: product.name,
            unit: product.unit,
            imageUrl: product.imageUrl,
            priceMinor: product.priceMinor,
            discountPriceMinor: product.discountPriceMinor ?? null,
            effectivePriceMinor: product.effectivePriceMinor,
            stock: product.stock,
            storeId: product.storeId.toString(),
            storeName: storeMap.get(product.storeId.toString()) ?? "Store",
            categoryId: product.categoryId.toString(),
            categoryName:
                categoryMap.get(product.categoryId.toString()) ?? "Grocery",
        };
        byId.set(item.id, item);
        return item;
    });

    return { grounded, byId };
}

function parseGeminiPayload(rawText: string): {
    reply: string;
    productIds: string[];
} {
    const cleaned = rawText
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/i, "");

    let parsed: unknown;
    try {
        parsed = JSON.parse(cleaned);
    } catch {
        throw new AiServiceError(
            502,
            "The AI grocery assistant returned an invalid response. Please try again.",
        );
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new AiServiceError(
            502,
            "The AI grocery assistant returned an invalid response. Please try again.",
        );
    }

    const record = parsed as { reply?: unknown; productIds?: unknown };
    if (
        typeof record.reply !== "string" ||
        !record.reply.trim() ||
        !Array.isArray(record.productIds) ||
        !record.productIds.every((id) => typeof id === "string")
    ) {
        throw new AiServiceError(
            502,
            "The AI grocery assistant returned an invalid response. Please try again.",
        );
    }

    return {
        reply: record.reply.trim(),
        productIds: record.productIds,
    };
}

async function askGroceryAssistant(
    payload: unknown,
): Promise<AiAssistantResponse> {
    const { message, history } = parseAssistantInput(payload);

    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
        throw new AiServiceError(
            503,
            "AI grocery assistant is not configured on the server.",
        );
    }

    const { grounded, byId } = await loadGroundedCatalog(message);
    const catalogContext =
        grounded.length > 0
            ? JSON.stringify(
                  grounded.map((item) => ({
                      id: item.id,
                      name: item.name,
                      category: item.categoryName,
                      store: item.storeName,
                      unit: item.unit,
                      priceBdt: Number((item.effectivePriceMinor / 100).toFixed(2)),
                      stock: item.stock,
                  })),
              )
            : "[]";

    const systemPrompt = [
        "You are GreenBasket's helpful AI Grocery Shopping Assistant.",
        "Help customers with grocery questions, meal-based ingredient suggestions, weekly shopping lists, unit/quantity guidance, and substitutes.",
        "Only recommend products from the supplied LIVE_CATALOG subset below. Never invent product IDs, availability, or prices.",
        "If an asked item is absent from the supplied LIVE_CATALOG subset, note that it is not shown in the available items provided (do not claim it is permanently unavailable if it is simply outside this subset) and suggest suitable available alternatives from LIVE_CATALOG if helpful.",
        'Respond strictly as JSON with shape {"reply": string, "productIds": string[]} where productIds contains up to 6 matching IDs from LIVE_CATALOG.',
        `LIVE_CATALOG: ${catalogContext}`,
    ].join("\n");

    const contents = [
        ...history.map((turn) => ({
            role: turn.role === "assistant" ? "model" : "user",
            parts: [{ text: turn.content }],
        })),
        { role: "user", parts: [{ text: message }] },
    ];

    const model = process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

    let response: Response;
    try {
        response = await fetch(url, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-goog-api-key": apiKey,
            },
            body: JSON.stringify({
                systemInstruction: { parts: [{ text: systemPrompt }] },
                contents,
                generationConfig: {
                    temperature: 0.4,
                    responseMimeType: "application/json",
                },
            }),
            signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
        });
    } catch (error) {
        if (error instanceof Error && error.name === "TimeoutError") {
            throw new AiServiceError(
                504,
                "The AI grocery assistant timed out. Please try again.",
            );
        }
        throw new AiServiceError(
            502,
            "Unable to reach the AI grocery assistant right now.",
        );
    }

    if (response.status === 429) {
        throw new AiServiceError(
            429,
            "The AI grocery assistant is temporarily busy. Please try again in a moment.",
        );
    }

    if (!response.ok) {
        throw new AiServiceError(
            502,
            "The AI grocery assistant could not process your request.",
        );
    }

    const body = (await response.json().catch(() => null)) as {
        candidates?: Array<{
            content?: { parts?: Array<{ text?: string }> };
        }>;
    } | null;

    const rawText =
        body?.candidates?.[0]?.content?.parts
            ?.map((part) => part.text ?? "")
            .join("") ?? "";

    if (!rawText.trim()) {
        throw new AiServiceError(
            502,
            "The AI grocery assistant returned an empty response.",
        );
    }

    const { reply, productIds } = parseGeminiPayload(rawText);

    const verifiedIds = Array.from(
        new Set(
            productIds.filter(
                (id) => ObjectId.isValid(id) && byId.has(id),
            ),
        ),
    ).slice(0, MAX_SUGGESTED_PRODUCTS);

    const suggestedProducts = verifiedIds
        .map((id) => byId.get(id))
        .filter((item): item is AiSuggestedProduct => Boolean(item));

    return {
        reply,
        suggestedProducts,
    };
}

export default {
    askGroceryAssistant,
};
