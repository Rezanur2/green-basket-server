import { ObjectId, type ClientSession, type Filter } from "mongodb";
import { client } from "../../config/db.ts";
import { categoryCollection } from "../category/category.model.ts";
import { storeCollection } from "../store/store.model.ts";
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
    type UpdateProductInput,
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
        additionalImages: product.additionalImages ?? [],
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

function parseAdditionalImages(value: unknown): string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
        throw new ProductServiceError(
            400,
            "additionalImages must be an array of image URLs.",
        );
    }
    if (value.length > 3) {
        throw new ProductServiceError(
            400,
            "You can add up to 3 additional product images.",
        );
    }
    return value.map((item) => parseImgbbUrl(item));
}

function validateUniqueImages(imageUrl: string, additionalImages: string[]) {
    const allImages = [imageUrl, ...additionalImages];
    if (new Set(allImages).size !== allImages.length) {
        throw new ProductServiceError(
            400,
            "Duplicate product image URLs are not allowed.",
        );
    }
}

function parseObjectId(value: unknown, field = "categoryId"): ObjectId {
    if (typeof value !== "string" || !ObjectId.isValid(value)) {
        throw new ProductServiceError(400, `Valid ${field} is required.`);
    }
    return new ObjectId(value);
}

function parsePriceMinor(value: unknown): number {
    if (!Number.isSafeInteger(value) || (value as number) <= 0) {
        throw new ProductServiceError(400, "priceMinor must be a positive integer.");
    }
    return value as number;
}

function parseDiscountPriceMinor(
    value: unknown,
    priceMinor: number,
): number | null {
    const discountPriceMinor = value ?? null;
    if (
        discountPriceMinor !== null &&
        (!Number.isSafeInteger(discountPriceMinor) ||
            (discountPriceMinor as number) <= 0 ||
            (discountPriceMinor as number) >= priceMinor)
    ) {
        throw new ProductServiceError(
            400,
            "discountPriceMinor must be a positive integer lower than priceMinor.",
        );
    }
    return discountPriceMinor as number | null;
}

function parseStock(value: unknown): number {
    if (!Number.isSafeInteger(value) || (value as number) < 0) {
        throw new ProductServiceError(400, "stock must be a non-negative integer.");
    }
    return value as number;
}

function getAvailability(stock: number): StockAvailability {
    if (stock <= 0) return "OUT_OF_STOCK";
    if (stock <= 5) return "LOW_STOCK";
    return "AVAILABLE";
}

function escapeRegex(value: string) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const loadAllProducts = async ({ search, categoryId, storeId }: {
    search?: string;
    categoryId?: unknown;
    storeId?: unknown;
}) => {
    const storeFilter: { isActive: boolean; _id?: ObjectId } = { isActive: true };
    const categoryFilter: { isActive: boolean; _id?: ObjectId } = { isActive: true };
    if (storeId !== undefined) storeFilter._id = parseObjectId(storeId, "storeId");
    if (categoryId !== undefined) categoryFilter._id = parseObjectId(categoryId);

    const [activeStores, activeCategories] = await Promise.all([
        storeCollection
            .find(storeFilter, { projection: { name: 1 } })
            .toArray(),
        categoryCollection
            .find(categoryFilter, { projection: { name: 1 } })
            .toArray(),
    ]);

    if (activeStores.length === 0 || activeCategories.length === 0) {
        return { products: [], total: 0 };
    }

    const storeMap = new Map(
        activeStores.map((store) => [store._id.toString(), store.name]),
    );
    const categoryMap = new Map(
        activeCategories.map((category) => [
            category._id.toString(),
            category.name,
        ]),
    );

    const filter: Filter<Omit<ProductRecord, "_id">> = {
        isDeleted: false,
        storeId: { $in: activeStores.map((store) => store._id) },
        categoryId: { $in: activeCategories.map((category) => category._id) },
    };

    const trimmedSearch = search?.trim();
    if (trimmedSearch) {
        const pattern = new RegExp(escapeRegex(trimmedSearch), "i");
        filter.$or = [{ name: pattern }, { description: pattern }];
    }

    const [rawProducts, total] = await Promise.all([
        productCollection
            .find(filter, {
                projection: { createdBy: 0, isDeleted: 0 },
            })
            .toArray(),
        productCollection.countDocuments(filter),
    ]);

    const products = rawProducts.map((product) => ({
        ...product,
        storeName: storeMap.get(product.storeId.toString()) ?? "",
        categoryName: categoryMap.get(product.categoryId.toString()) ?? "",
    }));

    return { products, total };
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

    const search = query.search?.trim();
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

    const categoryObjectId = parseObjectId(input.categoryId);
    const name = parseRequiredText(input.name, "Product name", 2, 120);
    const description = parseRequiredText(input.description, "Description", 1, 2000);
    const unit = parseRequiredText(input.unit, "Unit", 1, 40);
    const imageUrl = parseImgbbUrl(input.imageUrl);
    const additionalImages = parseAdditionalImages(input.additionalImages);
    validateUniqueImages(imageUrl, additionalImages);
    const priceMinor = parsePriceMinor(input.priceMinor);
    const discountPriceMinor = parseDiscountPriceMinor(
        input.discountPriceMinor,
        priceMinor,
    );
    const stock = parseStock(input.stock);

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
                additionalImages,
                priceMinor,
                discountPriceMinor,
                effectivePriceMinor: discountPriceMinor ?? priceMinor,
                stock,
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

const updateManagerProduct = async (
    productId: string,
    assignedStoreId: ObjectId,
    input: UpdateProductInput,
): Promise<ProductResponse> => {
    if (!ObjectId.isValid(productId)) {
        throw new ProductServiceError(400, "Invalid product ID.");
    }

    const updates: Partial<Omit<ProductRecord, "_id">> = {};

    if (input.name !== undefined) {
        updates.name = parseRequiredText(input.name, "Product name", 2, 120);
    }
    if (input.description !== undefined) {
        updates.description = parseRequiredText(
            input.description,
            "Description",
            1,
            2000,
        );
    }
    if (input.unit !== undefined) {
        updates.unit = parseRequiredText(input.unit, "Unit", 1, 40);
    }
    if (input.imageUrl !== undefined) {
        updates.imageUrl = parseImgbbUrl(input.imageUrl);
    }
    if (input.additionalImages !== undefined) {
        updates.additionalImages = parseAdditionalImages(input.additionalImages);
    }
    if (input.categoryId !== undefined) {
        updates.categoryId = parseObjectId(input.categoryId);
    }
    if (input.priceMinor !== undefined) {
        updates.priceMinor = parsePriceMinor(input.priceMinor);
    }
    if (input.discountPriceMinor !== undefined) {
        if (
            input.discountPriceMinor !== null &&
            (!Number.isSafeInteger(input.discountPriceMinor) ||
                input.discountPriceMinor <= 0)
        ) {
            throw new ProductServiceError(
                400,
                "discountPriceMinor must be a positive integer lower than priceMinor.",
            );
        }
        updates.discountPriceMinor = input.discountPriceMinor;
    }
    if (input.stock !== undefined) {
        updates.stock = parseStock(input.stock);
    }

    if (Object.keys(updates).length === 0) {
        throw new ProductServiceError(
            400,
            "No valid product fields provided for update.",
        );
    }

    const filter = {
        _id: new ObjectId(productId),
        storeId: assignedStoreId,
        isDeleted: false,
    };

    async function applyUpdate(session: ClientSession): Promise<ProductResponse> {
        const updateFields = { ...updates };
        const now = new Date();
        const existing = await productCollection.findOne(filter, {
            projection: {
                categoryId: 1,
                imageUrl: 1,
                additionalImages: 1,
                priceMinor: 1,
                discountPriceMinor: 1,
            },
            session,
        });

        if (!existing) {
            throw new ProductServiceError(404, "Product not found.");
        }

        const resultingImageUrl = updates.imageUrl ?? existing.imageUrl;
        const resultingAdditionalImages =
            updates.additionalImages !== undefined
                ? updates.additionalImages
                : (existing.additionalImages ?? []);
        validateUniqueImages(resultingImageUrl, resultingAdditionalImages);

        if (
            updates.categoryId &&
            !updates.categoryId.equals(existing.categoryId)
        ) {
            const activeCategory = await categoryCollection.findOneAndUpdate(
                { _id: updates.categoryId, isActive: true },
                { $set: { lastReferencedAt: now } },
                { projection: { _id: 1 }, session },
            );

            if (!activeCategory) {
                throw new ProductServiceError(
                    400,
                    "Selected category is not available.",
                );
            }
        }

        const resultingPrice = updates.priceMinor ?? existing.priceMinor;
        const resultingDiscount =
            "discountPriceMinor" in updates
                ? (updates.discountPriceMinor ?? null)
                : existing.discountPriceMinor;

        if (
            resultingDiscount !== null &&
            resultingDiscount >= resultingPrice
        ) {
            throw new ProductServiceError(
                400,
                "discountPriceMinor must be a positive integer lower than priceMinor.",
            );
        }

        if (
            updateFields.priceMinor !== undefined ||
            "discountPriceMinor" in updateFields
        ) {
            updateFields.effectivePriceMinor =
                resultingDiscount ?? resultingPrice;
        }

        updateFields.updatedAt = now;

        const updated = await productCollection.findOneAndUpdate(
            filter,
            { $set: updateFields },
            { returnDocument: "after", session },
        );

        if (!updated) {
            throw new ProductServiceError(404, "Product not found.");
        }

        return toProductResponse(updated);
    }

    const session = client.startSession();

    try {
        return await session.withTransaction(() => applyUpdate(session));
    } finally {
        await session.endSession();
    }
};

const softDeleteManagerProduct = async (
    productId: string,
    assignedStoreId: ObjectId,
): Promise<void> => {
    if (!ObjectId.isValid(productId)) {
        throw new ProductServiceError(400, "Invalid product ID.");
    }

    const filter = {
        _id: new ObjectId(productId),
        storeId: assignedStoreId,
        isDeleted: false,
    };

    const result = await productCollection.updateOne(filter, {
        $set: {
            isDeleted: true,
            updatedAt: new Date(),
        },
    });

    if (result.matchedCount === 0) {
        throw new ProductServiceError(404, "Product not found.");
    }
};

export default {
    loadAllProducts,
    loadManagerProducts,
    createManagerProduct,
    updateManagerProduct,
    softDeleteManagerProduct,
};
