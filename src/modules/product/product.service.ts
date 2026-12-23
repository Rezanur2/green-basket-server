import { ObjectId, type Filter } from "mongodb";
import { client } from "../../config/db.ts";
import { categoryCollection } from "../category/category.model.ts";
import {
    productCollection,
    type CreateProductInput,
    type LoadManagerProductsQuery,
    type ManagerProductListMeta,
    type ManagerProductResponse,
    type ProductInfo,
    type ProductRecord,
    type ProductResponse,
    type StockAvailability,
} from "./product.model.ts";

const ALLOWED_IMAGE_HOSTS = new Set(["i.ibb.co", "i.ibb.co.com"]);

export class ProductServiceError extends Error {
    statusCode: number;

    constructor(statusCode: number, message: string) {
        super(message);
        this.statusCode = statusCode;
    }
}

function toProductInfo(product: ProductRecord): ProductInfo {
    return {
        id: product._id.toString(),
        storeId: product.storeId.toString(),
        categoryId: product.categoryId.toString(),
        name: product.name,
        description: product.description,
        unit: product.unit,
        imageUrl: product.imageUrl,
        priceMinor: product.priceMinor,
        discountPriceMinor: product.discountPriceMinor,
        effectivePriceMinor: product.effectivePriceMinor,
        stock: product.stock,
        createdAt: product.createdAt.toISOString(),
        updatedAt: product.updatedAt.toISOString(),
    };
}

function toProductResponse(product: ProductRecord): ProductResponse {
    return {
        ...toProductInfo(product),
        createdBy: product.createdBy.toString(),
        isDeleted: product.isDeleted,
    };
}

function parseRequiredText(
    value: unknown,
    fieldName: string,
    minLength: number,
    maxLength: number,
): string {
    if (typeof value !== "string") {
        throw new ProductServiceError(400, `${fieldName} is required.`);
    }

    const trimmed = value.trim();
    if (trimmed.length < minLength || trimmed.length > maxLength) {
        throw new ProductServiceError(
            400,
            `${fieldName} must be between ${minLength} and ${maxLength} characters.`,
        );
    }

    return trimmed;
}

function parseImgbbUrl(value: unknown): string {
    if (typeof value !== "string" || !value.trim()) {
        throw new ProductServiceError(400, "Product image URL is required.");
    }

    const trimmed = value.trim();
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new ProductServiceError(400, "Enter a valid HTTPS ImgBB image URL.");
    }

    const hostname = parsed.hostname.toLowerCase();
    if (
        parsed.protocol !== "https:" ||
        !ALLOWED_IMAGE_HOSTS.has(hostname) ||
        parsed.pathname.length <= 1
    ) {
        throw new ProductServiceError(
            400,
            "Product image must be a valid HTTPS ImgBB image URL.",
        );
    }

    return trimmed;
}

function getAvailability(stock: number): StockAvailability {
    if (stock <= 0) return "OUT_OF_STOCK";
    if (stock <= 5) return "LOW_STOCK";
    return "AVAILABLE";
}

function escapeRegex(value: string) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const loadAllProducts = async () => {
    return productCollection
        .find({ isDeleted: false }, { projection: { createdBy: 0, isDeleted: 0 } })
        .toArray();
};

const loadManagerProducts = async (
    assignedStoreId: ObjectId,
    query: LoadManagerProductsQuery,
): Promise<{
    products: ManagerProductResponse[];
    meta: ManagerProductListMeta;
}> => {
    const baseFilter: Filter<Omit<ProductRecord, "_id">> = {
        storeId: assignedStoreId,
        isDeleted: false,
    };
    const filter: Filter<Omit<ProductRecord, "_id">> = { ...baseFilter };

    const search = query.q?.trim();
    if (search) {
        filter.name = new RegExp(escapeRegex(search), "i");
    }

    if (query.categoryId) {
        if (!ObjectId.isValid(query.categoryId)) {
            throw new ProductServiceError(400, "Invalid categoryId filter.");
        }
        filter.categoryId = new ObjectId(query.categoryId);
    }

    if (query.stockState === "OUT_OF_STOCK") {
        filter.stock = 0;
    } else if (query.stockState === "LOW_STOCK") {
        filter.stock = { $gte: 1, $lte: 5 };
    } else if (query.stockState === "AVAILABLE") {
        filter.stock = { $gte: 6 };
    }

    const skip = (query.page - 1) * query.limit;
    if (!Number.isSafeInteger(skip) || skip < 0 || skip > 500000) {
        throw new ProductServiceError(400, "Page number is out of range.");
    }

    const hasFilters = Boolean(
        search || query.categoryId || query.stockState,
    );

    const storeTotalPromise = productCollection.countDocuments(baseFilter);

    const filteredTotalPromise = hasFilters
        ? productCollection.countDocuments(filter)
        : storeTotalPromise;

    const [
        products,
        total,
        storeTotal,
        availableCount,
        lowStockCount,
        storeCategoryIds,
    ] = await Promise.all([
        productCollection
            .find(filter)
            .sort({ createdAt: -1, _id: -1 })
            .skip(skip)
            .limit(query.limit)
            .toArray(),
        filteredTotalPromise,
        storeTotalPromise,
        productCollection.countDocuments({
            ...baseFilter,
            stock: { $gte: 6 },
        }),
        productCollection.countDocuments({
            ...baseFilter,
            stock: { $gte: 1, $lte: 5 },
        }),
        productCollection.distinct("categoryId", baseFilter),
    ]);

    const outOfStockCount = Math.max(
        0,
        storeTotal - availableCount - lowStockCount,
    );

    const categoryMap = new Map<string, { name: string; isActive: boolean }>();
    const categoryOptions = [];
    if (storeCategoryIds.length > 0) {
        const categories = await categoryCollection
            .find(
                { _id: { $in: storeCategoryIds } },
                { projection: { name: 1, isActive: 1 } },
            )
            .sort({ name: 1 })
            .toArray();

        for (const category of categories) {
            const id = category._id.toString();
            categoryMap.set(id, {
                name: category.name,
                isActive: category.isActive,
            });
            categoryOptions.push({
                id,
                name: category.name,
                isActive: category.isActive,
            });
        }
    }

    return {
        products: products.map((product) => {
            const category = categoryMap.get(product.categoryId.toString());
            return {
                ...toProductInfo(product),
                categoryName: category?.name ?? "Unknown category",
                categoryIsActive: category?.isActive ?? false,
                availability: getAvailability(product.stock),
            };
        }),
        meta: {
            page: query.page,
            limit: query.limit,
            total,
            totalPages: Math.max(1, Math.ceil(total / query.limit)),
            counts: {
                total: storeTotal,
                available: availableCount,
                lowStock: lowStockCount,
                outOfStock: outOfStockCount,
            },
            categories: categoryOptions,
        },
    };
};

const createManagerProduct = async (
    actingUserId: string,
    assignedStoreId: ObjectId,
    input: CreateProductInput,
): Promise<ProductResponse> => {
    if (!ObjectId.isValid(actingUserId)) {
        throw new ProductServiceError(401, "Unauthorized");
    }

    if (typeof input.categoryId !== "string" || !ObjectId.isValid(input.categoryId)) {
        throw new ProductServiceError(400, "Valid categoryId is required.");
    }

    const name = parseRequiredText(input.name, "Product name", 2, 120);
    const description = parseRequiredText(input.description, "Description", 1, 2000);
    const unit = parseRequiredText(input.unit, "Unit", 1, 40);
    const imageUrl = parseImgbbUrl(input.imageUrl);

    if (!Number.isSafeInteger(input.priceMinor) || input.priceMinor <= 0) {
        throw new ProductServiceError(
            400,
            "priceMinor must be a positive integer.",
        );
    }

    const discountPriceMinor = input.discountPriceMinor ?? null;
    if (
        discountPriceMinor !== null &&
        (!Number.isSafeInteger(discountPriceMinor) ||
            discountPriceMinor <= 0 ||
            discountPriceMinor >= input.priceMinor)
    ) {
        throw new ProductServiceError(
            400,
            "discountPriceMinor must be a positive integer lower than priceMinor.",
        );
    }

    if (!Number.isSafeInteger(input.stock) || input.stock < 0) {
        throw new ProductServiceError(
            400,
            "stock must be a non-negative integer.",
        );
    }

    const categoryObjectId = new ObjectId(input.categoryId);
    const session = client.startSession();

    try {
        return await session.withTransaction(async () => {
            const now = new Date();
            const activeCategory = await categoryCollection.findOneAndUpdate(
                { _id: categoryObjectId, isActive: true },
                { $set: { lastReferencedAt: now } },
                { projection: { _id: 1 }, session },
            );

            if (!activeCategory) {
                throw new ProductServiceError(
                    400,
                    "Selected category is not available.",
                );
            }

            const newProduct = {
                storeId: assignedStoreId,
                categoryId: categoryObjectId,
                createdBy: new ObjectId(actingUserId),
                name,
                description,
                unit,
                imageUrl,
                priceMinor: input.priceMinor,
                discountPriceMinor,
                effectivePriceMinor: discountPriceMinor ?? input.priceMinor,
                stock: input.stock,
                isDeleted: false,
                createdAt: now,
                updatedAt: now,
            };

            const result = await productCollection.insertOne(newProduct, {
                session,
            });

            return toProductResponse({
                _id: result.insertedId,
                ...newProduct,
            });
        });
    } finally {
        await session.endSession();
    }
};

export default {
    loadAllProducts,
    loadManagerProducts,
    createManagerProduct,
};