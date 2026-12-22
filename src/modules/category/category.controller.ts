import type { NextFunction, Request, Response } from "express";
import categoryService, {
    CategoryServiceError,
    toCategorySlug,
} from "./category.service.ts";

function validateCategoryName(rawName: unknown): string {
    if (typeof rawName !== "string") {
        throw new CategoryServiceError(400, "Category name is required.");
    }
    const name = rawName.trim();
    if (name.length < 2 || name.length > 80) {
        throw new CategoryServiceError(
            400,
            "Category name must be between 2 and 80 characters.",
        );
    }
    if (!toCategorySlug(name)) {
        throw new CategoryServiceError(
            400,
            "Category name must include letters or numbers.",
        );
    }
    return name;
}

function handleError(
    error: unknown,
    res: Response,
    next: NextFunction,
) {
    if (error instanceof CategoryServiceError) {
        res.status(error.statusCode).json({
            success: false,
            message: error.message,
        });
        return;
    }
    next(error);
}

const getPublicCategories = async (
    _req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const categories = await categoryService.getCategories();
        res.status(200).json({
            success: true,
            data: categories,
        });
    } catch (error) {
        handleError(error, res, next);
    }
};

const getAdminCategories = async (
    _req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const categories = await categoryService.getCategories(true);
        res.status(200).json({
            success: true,
            data: categories,
        });
    } catch (error) {
        handleError(error, res, next);
    }
};

const createCategory = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const name = validateCategoryName(req.body?.name);
        const category = await categoryService.createCategory(name);

        res.status(201).json({
            success: true,
            message: "Category created successfully.",
            data: category,
        });
    } catch (error) {
        handleError(error, res, next);
    }
};

const updateCategory = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const categoryId = Array.isArray(req.params.id)
            ? req.params.id[0]
            : req.params.id;
        if (!categoryId) {
            throw new CategoryServiceError(400, "Category ID is required.");
        }

        const body = req.body;
        if (!body || typeof body !== "object" || Array.isArray(body)) {
            throw new CategoryServiceError(400, "Invalid request body.");
        }

        const updates: { name?: string; isActive?: boolean } = {};
        if ("name" in body && body.name !== undefined) {
            updates.name = validateCategoryName(body.name);
        }
        if ("isActive" in body && body.isActive !== undefined) {
            if (typeof body.isActive !== "boolean") {
                throw new CategoryServiceError(
                    400,
                    "isActive must be a boolean.",
                );
            }
            updates.isActive = body.isActive;
        }

        if (Object.keys(updates).length === 0) {
            throw new CategoryServiceError(
                400,
                "Provide name or isActive to update.",
            );
        }

        const category = await categoryService.updateCategory(
            categoryId,
            updates,
        );

        res.status(200).json({
            success: true,
            message: "Category updated successfully.",
            data: category,
        });
    } catch (error) {
        handleError(error, res, next);
    }
};

const deleteCategory = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const categoryId = Array.isArray(req.params.id)
            ? req.params.id[0]
            : req.params.id;
        if (!categoryId) {
            throw new CategoryServiceError(400, "Category ID is required.");
        }

        await categoryService.deleteCategory(categoryId);

        res.status(200).json({
            success: true,
            message: "Category deleted successfully.",
        });
    } catch (error) {
        handleError(error, res, next);
    }
};

export const CategoryController = {
    getPublicCategories,
    getAdminCategories,
    createCategory,
    updateCategory,
    deleteCategory,
};
