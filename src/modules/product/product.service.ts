import { ObjectId, type ClientSession, type Filter, type Sort } from "mongodb";
import { client } from "../../config/db.ts";
import { categoryCollection } from "../category/category.model.ts";
import { storeCollection } from "../store/store.model.ts";
import {
    productCollection,
    type AdminProductListMeta,
    type AdminProductResponse,
    type CreateProductInput,
    type LoadAdminProductsQuery,
    type LoadManagerProductsQuery,
    type ManagerProductListMeta,
    type ManagerProductResponse,
    type ProductDetailsResponse,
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

function toProductInfo(
    product: Omit<ProductRecord, "createdBy" | "isDeleted">,
): ProductInfo {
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

function parseOptionalPriceMinor(
    value: unknown,
    fieldName: string,
): number | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "string") {
        throw new ProductServiceError(400, `Invalid ${fieldName}.`);
    }

    const trimmed = value.trim();
    if (!trimmed) return undefined;

    if (!/^\d+$/.test(trimmed)) {
        throw new ProductServiceError(
            400,
            `${fieldName} must be a non-negative integer.`,
        );
    }

    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new ProductServiceError(
            400,
            `${fieldName} must be a non-negative integer.`,
        );
    }

    return parsed;
}

function parseOptionalBoolean(
    value: unknown,
    fieldName: string,
): boolean | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "string") {
        throw new ProductServiceError(400, `Invalid ${fieldName} filter.`);
    }

    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;

    throw new ProductServiceError(400, `${fieldName} must be true or false.`);
}

type ProductSort = "featured" | "newest" | "price_asc" | "price_desc";

const VALID_SORTS = new Set<ProductSort>([
    "featured",
    "newest",
    "price_asc",
    "price_desc",
]);

const SORT_MAP: Record<Exclude<ProductSort, "featured">, Sort> = {
    newest: { createdAt: -1, _id: -1 },
    price_asc: { effectivePriceMinor: 1, _id: 1 },
    price_desc: { effectivePriceMinor: -1, _id: -1 },
};

function parseOptionalSort(value: unknown): ProductSort {
    if (value === undefined) return "featured";
    if (typeof value !== "string") {
        throw new ProductServiceError(400, "Invalid sort parameter.");
    }

    const trimmed = value.trim();
    if (!trimmed) return "featured";
    if (!VALID_SORTS.has(trimmed as ProductSort)) {
        throw new ProductServiceError(400, "Invalid sort parameter.");
    }

    return trimmed as ProductSort;
}

const loadAllProducts = async ({
    search,
    categoryId,
    storeId,
    minPriceMinor,
    maxPriceMinor,
    inStock,
    offers,
    sort,
    page = 1,
    limit = 12,
}: {
    search?: string;
    categoryId?: unknown;
    storeId?: unknown;
    minPriceMinor?: unknown;
    maxPriceMinor?: unknown;
    inStock?: unknown;
    offers?: unknown;
    sort?: unknown;
    page?: number;
    limit?: number;
}) => {
    const parsedMinPrice = parseOptionalPriceMinor(minPriceMinor, "minPriceMinor");
    const parsedMaxPrice = parseOptionalPriceMinor(maxPriceMinor, "maxPriceMinor");
    const parsedInStock = parseOptionalBoolean(inStock, "inStock");
    const parsedOffers = parseOptionalBoolean(offers, "offers");
    const parsedSort = parseOptionalSort(sort);
    if (
        parsedMinPrice !== undefined &&
        parsedMaxPrice !== undefined &&
        parsedMinPrice > parsedMaxPrice
    ) {
        throw new ProductServiceError(
            400,
            "minPriceMinor cannot exceed maxPriceMinor.",
        );
    }

    const skip = (page - 1) * limit;
    if (!Number.isSafeInteger(skip) || skip < 0 || skip > 500000) {
        throw new ProductServiceError(400, "Page number is out of range.");
    }

    const storeFilter: { isActive: boolean; _id?: ObjectId } = { isActive: true };
    const categoryFilter: { isActive: boolean; _id?: ObjectId } = { isActive: true };
    if (storeId !== undefined) {
        if (typeof storeId !== "string") {
            throw new ProductServiceError(400, "Invalid storeId filter.");
        }
        const trimmedStoreId = storeId.trim();
        if (trimmedStoreId) {
            storeFilter._id = parseObjectId(trimmedStoreId, "storeId");
        }
    }
    if (categoryId !== undefined) {
        if (typeof categoryId !== "string") {
            throw new ProductServiceError(400, "Invalid categoryId filter.");
        }
        const trimmedCategoryId = categoryId.trim();
        if (trimmedCategoryId) {
            categoryFilter._id = parseObjectId(trimmedCategoryId);
        }
    }

    const [activeStores, activeCategories] = await Promise.all([
        storeCollection
            .find(storeFilter, { projection: { name: 1 } })
            .toArray(),
        categoryCollection
            .find(categoryFilter, { projection: { name: 1 } })
            .toArray(),
    ]);

    if (activeStores.length === 0 || activeCategories.length === 0) {
        return {
            products: [],
            page,
            limit,
            total: 0,
            totalPages: 1,
            offerCount: 0,
        };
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

    if (parsedMinPrice !== undefined || parsedMaxPrice !== undefined) {
        const priceFilter: { $gte?: number; $lte?: number } = {};
        if (parsedMinPrice !== undefined) priceFilter.$gte = parsedMinPrice;
        if (parsedMaxPrice !== undefined) priceFilter.$lte = parsedMaxPrice;
        filter.effectivePriceMinor = priceFilter;
    }

    if (parsedInStock) {
        filter.stock = { $gt: 0 };
    }

    const offerCountFilter: Filter<Omit<ProductRecord, "_id">> = {
        ...filter,
        discountPriceMinor: { $gt: 0 },
        $expr: { $lt: ["$discountPriceMinor", "$priceMinor"] },
    };
    const listFilter = parsedOffers ? offerCountFilter : filter;

    const totalPromise = productCollection.countDocuments(listFilter);
    const offerCountPromise = parsedOffers
        ? totalPromise
        : productCollection.countDocuments(offerCountFilter);

    const productsPromise =
        parsedSort === "featured"
            ? productCollection
                  .aggregate<Omit<ProductRecord, "createdBy" | "isDeleted">>([
                      { $match: listFilter },
                      {
                          $addFields: {
                              isInStockRank: {
                                  $gt: ["$stock", 0],
                              },
                              isDiscountedRank: {
                                  $and: [
                                      {
                                          $gt: [
                                              {
                                                  $ifNull: [
                                                      "$discountPriceMinor",
                                                      0,
                                                  ],
                                              },
                                              0,
                                          ],
                                      },
                                      {
                                          $lt: [
                                              "$discountPriceMinor",
                                              "$priceMinor",
                                          ],
                                      },
                                  ],
                              },
                          },
                      },
                      {
                          $sort: {
                              isInStockRank: -1,
                              isDiscountedRank: -1,
                              createdAt: -1,
                              _id: -1,
                          },
                      },
                      { $skip: skip },
                      { $limit: limit },
                      {
                          $project: {
                              createdBy: 0,
                              isDeleted: 0,
                              isInStockRank: 0,
                              isDiscountedRank: 0,
                          },
                      },
                  ])
                  .toArray()
            : productCollection
                  .find(listFilter, {
                      projection: { createdBy: 0, isDeleted: 0 },
                  })
                  .sort(SORT_MAP[parsedSort])
                  .skip(skip)
                  .limit(limit)
                  .toArray();

    const [rawProducts, total, offerCount] = await Promise.all([
        productsPromise,
        totalPromise,
        offerCountPromise,
    ]);

    const products = rawProducts.map((product) => ({
        ...product,
        storeName: storeMap.get(product.storeId.toString()) ?? "",
        categoryName: categoryMap.get(product.categoryId.toString()) ?? "",
    }));

    return {
        products,
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        offerCount,
    };
};

function applyStockStateFilter(
    filter: Filter<Omit<ProductRecord, "_id">>,
    stockState?: StockAvailability,
) {
    if (stockState === "OUT_OF_STOCK") {
        filter.stock = 0;
    } else if (stockState === "LOW_STOCK") {
        filter.stock = { $gte: 1, $lte: 5 };
    } else if (stockState === "AVAILABLE") {
        filter.stock = { $gte: 6 };
    }
}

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

    applyStockStateFilter(filter, query.stockState);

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

const loadProductById = async (
    productId: string,
): Promise<ProductDetailsResponse> => {
    const objectId = parseObjectId(productId, "productId");

    const product = await productCollection.findOne(
        { _id: objectId, isDeleted: false },
        { projection: { createdBy: 0, isDeleted: 0 } },
    );

    if (!product) {
        throw new ProductServiceError(404, "Product not found.");
    }

    const [store, category] = await Promise.all([
        storeCollection.findOne(
            { _id: product.storeId, isActive: true },
            { projection: { name: 1, logoUrl: 1, address: 1, phone: 1 } },
        ),
        categoryCollection.findOne(
            { _id: product.categoryId, isActive: true },
            { projection: { name: 1 } },
        ),
    ]);

    if (!store || !category) {
        throw new ProductServiceError(404, "Product not found.");
    }

    return {
        ...toProductInfo(product),
        categoryName: category.name,
        storeName: store.name,
        store: {
            id: store._id.toString(),
            name: store.name,
            logoUrl: store.logoUrl ?? "",
            address: store.address ?? "",
            phone: store.phone ?? "",
        },
        availability: getAvailability(product.stock),
    };
};

const loadAdminProducts = async (
    query: LoadAdminProductsQuery,
): Promise<{
    products: AdminProductResponse[];
    meta: AdminProductListMeta;
}> => {
    const filter: Filter<Omit<ProductRecord, "_id">> = {};

    if (query.storeId) {
        if (!ObjectId.isValid(query.storeId)) {
            throw new ProductServiceError(400, "Invalid storeId filter.");
        }
        filter.storeId = new ObjectId(query.storeId);
    }

    if (query.categoryId) {
        if (!ObjectId.isValid(query.categoryId)) {
            throw new ProductServiceError(400, "Invalid categoryId filter.");
        }
        filter.categoryId = new ObjectId(query.categoryId);
    }

    if (typeof query.isDeleted === "boolean") {
        filter.isDeleted = query.isDeleted;
    }

    applyStockStateFilter(filter, query.stockState);

    const search = query.search?.trim();
    if (search) {
        const pattern = new RegExp(escapeRegex(search), "i");
        filter.$or = [{ name: pattern }, { description: pattern }];
    }

    const skip = (query.page - 1) * query.limit;
    if (!Number.isSafeInteger(skip) || skip < 0 || skip > 500000) {
        throw new ProductServiceError(400, "Page number is out of range.");
    }

    const [products, total] = await Promise.all([
        productCollection
            .find(filter)
            .sort({ createdAt: -1, _id: -1 })
            .skip(skip)
            .limit(query.limit)
            .toArray(),
        productCollection.countDocuments(filter),
    ]);

    const storeIds = Array.from(
        new Set(products.map((product) => product.storeId.toString())),
    ).map((id) => new ObjectId(id));
    const categoryIds = Array.from(
        new Set(products.map((product) => product.categoryId.toString())),
    ).map((id) => new ObjectId(id));

    const [stores, categories] = await Promise.all([
        storeIds.length > 0
            ? storeCollection
                  .find(
                      { _id: { $in: storeIds } },
                      { projection: { name: 1, isActive: 1 } },
                  )
                  .toArray()
            : Promise.resolve([]),
        categoryIds.length > 0
            ? categoryCollection
                  .find(
                      { _id: { $in: categoryIds } },
                      { projection: { name: 1, isActive: 1 } },
                  )
                  .toArray()
            : Promise.resolve([]),
    ]);

    const storeMap = new Map<string, { name: string; isActive: boolean }>();
    for (const store of stores) {
        storeMap.set(store._id.toString(), {
            name: store.name,
            isActive: store.isActive,
        });
    }

    const categoryMap = new Map<string, { name: string; isActive: boolean }>();
    for (const category of categories) {
        categoryMap.set(category._id.toString(), {
            name: category.name,
            isActive: category.isActive,
        });
    }

    return {
        products: products.map((product) => {
            const store = storeMap.get(product.storeId.toString());
            const category = categoryMap.get(product.categoryId.toString());
            return {
                ...toProductResponse(product as ProductRecord),
                storeName: store?.name ?? "Unknown store",
                storeIsActive: store?.isActive ?? false,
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
        },
    };
};

export default {
    loadAllProducts,
    loadProductById,
    loadManagerProducts,
    loadAdminProducts,
    createManagerProduct,
    updateManagerProduct,
    softDeleteManagerProduct,
};
