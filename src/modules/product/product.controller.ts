import type { NextFunction, Request, Response } from "express";
import type { ObjectId } from "mongodb";
import type { CreateProductInput } from "./product.model.ts";
import productService, { ProductServiceError } from "./product.service.ts";

const getAllProducts = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const products = await productService.loadAllProducts();

        res.status(200).json({
            success: true,
            data: products,
        });
    } catch (error) {
        next(error);
    }
};

const createProduct = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const body = req.body;
        if (!body || typeof body !== "object" || Array.isArray(body)) {
            throw new ProductServiceError(400, "Invalid request body.");
        }

        const actingUserId = String(res.locals.user?.id ?? "");
        const assignedStoreId = res.locals.assignedStoreId as ObjectId | undefined;
        if (!assignedStoreId) {
            throw new ProductServiceError(403, "No store is assigned to your account.");
        }

        const product = await productService.createManagerProduct(
            actingUserId,
            assignedStoreId,
            body as CreateProductInput,
        );

        res.status(201).json({
            success: true,
            message: "Product created successfully.",
            data: product,
        });
    } catch (error) {
        next(error);
    }
};

export const ProductController = {
    getAllProducts,
    createProduct,
};