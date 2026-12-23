import { MongoServerError, ObjectId } from "mongodb";
import { client, db } from "../../config/db.ts";
import {
    categoryCollection,
    type CategoryRecord,
    type CategoryResponse,
} from "./category.model.ts";

export class CategoryServiceError extends Error {
    statusCode: number;

    constructor(statusCode: number, message: string) {
        super(message);
        this.statusCode = statusCode;
    }
}

export function toCategorySlug(name: string) {
    return name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
}

function toCategoryResponse(category: CategoryRecord): CategoryResponse {
    return {
        id: category._id.toString(),
        name: category.name,
        slug: category.slug,
        isActive: category.isActive,
        createdAt: category.createdAt.toISOString(),
        updatedAt: category.updatedAt.toISOString(),
    };
}

function handleDuplicateError(error: unknown): never {
    if (error instanceof MongoServerError && error.code === 11000) {
        throw new CategoryServiceError(
            409,
            "A category with this name or slug already exists.",
        );
    }
    throw error;
}

const getCategories = async (
    includeInactive = false,
): Promise<CategoryResponse[]> => {
    const filter = includeInactive ? {} : { isActive: true };

    const categories = await categoryCollection
        .find(filter)
        .collation({ locale: "en", strength: 2 })
        .sort({ name: 1, _id: 1 })
        .toArray();

    return categories.map(toCategoryResponse);
};

const createCategory = async (name: string): Promise<CategoryResponse> => {
    const now = new Date();
    const newCategory = {
        name,
        slug: toCategorySlug(name),
        isActive: true,
        createdAt: now,
        updatedAt: now,
    };

    try {
        const result = await categoryCollection.insertOne(newCategory);
        return toCategoryResponse({
            _id: result.insertedId,
            ...newCategory,
        });
    } catch (error) {
        handleDuplicateError(error);
    }
};

const updateCategory = async (
    categoryId: string,
    input: { name?: string; isActive?: boolean },
): Promise<CategoryResponse> => {
    if (!ObjectId.isValid(categoryId)) {
        throw new CategoryServiceError(400, "Invalid category ID.");
    }

    const updateFields: Partial<Omit<CategoryRecord, "_id">> = {
        updatedAt: new Date(),
    };

    if (input.isActive !== undefined) {
        updateFields.isActive = input.isActive;
    }

    if (input.name !== undefined) {
        updateFields.name = input.name;
        updateFields.slug = toCategorySlug(input.name);
    }

    try {
        const updated = await categoryCollection.findOneAndUpdate(
            { _id: new ObjectId(categoryId) },
            { $set: updateFields },
            { returnDocument: "after" },
        );

        if (!updated) {
            throw new CategoryServiceError(404, "Category not found.");
        }

        return toCategoryResponse(updated);
    } catch (error) {
        handleDuplicateError(error);
    }
};

const deleteCategory = async (categoryId: string): Promise<void> => {
    if (!ObjectId.isValid(categoryId)) {
        throw new CategoryServiceError(400, "Invalid category ID.");
    }

    const targetId = new ObjectId(categoryId);
    const session = client.startSession();

    try {
        await session.withTransaction(async () => {
            const referencedProduct = await db
                .collection("products")
                .findOne(
                    { categoryId: targetId },
                    { projection: { _id: 1 }, session },
                );

            if (referencedProduct) {
                throw new CategoryServiceError(
                    409,
                    "Cannot delete category because it is referenced by existing products.",
                );
            }

            const result = await categoryCollection.deleteOne(
                { _id: targetId },
                { session },
            );
            if (result.deletedCount === 0) {
                throw new CategoryServiceError(404, "Category not found.");
            }
        });
    } finally {
        await session.endSession();
    }
};

export default {
    getCategories,
    createCategory,
    updateCategory,
    deleteCategory,
};
