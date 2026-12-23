import { ObjectId } from "mongodb";
import { client } from "../../config/db.ts";
import { categoryCollection } from "../category/category.model.ts";
import {
    productCollection,
    type CreateProductInput,
    type ProductRecord,
    type ProductResponse,
} from "./product.model.ts";

const ALLOWED_IMAGE_HOSTS = new Set(["i.ibb.co", "i.ibb.co.com"]);

export class ProductServiceError extends Error {
    statusCode: number;

    constructor(statusCode: number, message: string) {
        super(message);
        this.statusCode = statusCode;
    }
}

function toProductResponse(product: ProductRecord): ProductResponse {
    return {
        id: product._id.toString(),
        storeId: product.storeId.toString(),
        categoryId: product.categoryId.toString(),
        createdBy: product.createdBy.toString(),
        name: product.name,
        description: product.description,
        unit: product.unit,
        imageUrl: product.imageUrl,
        priceMinor: product.priceMinor,
        discountPriceMinor: product.discountPriceMinor,
        effectivePriceMinor: product.effectivePriceMinor,
        stock: product.stock,
        isDeleted: product.isDeleted,
        createdAt: product.createdAt.toISOString(),
        updatedAt: product.updatedAt.toISOString(),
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

const loadAllProducts = async () => {
    return productCollection
        .find({ isDeleted: false }, { projection: { createdBy: 0, isDeleted: 0 } })
        .toArray();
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
    createManagerProduct,
};