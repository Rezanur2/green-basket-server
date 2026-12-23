import type { NextFunction, Request, Response } from "express";
import type { ObjectId } from "mongodb";
import type {
    CreateProductInput,
    StockAvailability,
    UpdateProductInput,
} from "./product.model.ts";
import productService, { ProductServiceError } from "./product.service.ts";

const VALID_STOCK_STATES = new Set<StockAvailability>([
    "OUT_OF_STOCK",
    "LOW_STOCK",
    "AVAILABLE",
]);

function parsePositiveInt(value: unknown, defaultValue: number, max?: number) {
    if (value === undefined || value === "") return defaultValue;
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new ProductServiceError(400, "Invalid pagination parameter.");
    }
    return max ? Math.min(parsed, max) : parsed;
}

const getAllProducts = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const search =
            typeof req.query.search === "string" ? req.query.search : undefined;
        const result = await productService.loadAllProducts({
            search,
            categoryId: req.query.categoryId,
            storeId: req.query.storeId,
            minPriceMinor: req.query.minPriceMinor,
            maxPriceMinor: req.query.maxPriceMinor,
            inStock: req.query.inStock,
            offers: req.query.offers,
            sort: req.query.sort,
        });

        res.status(200).json({
            success: true,
            data: result.products,
            meta: {
                total: result.total,
                offerCount: result.offerCount,
            },
        });
    } catch (error) {
        next(error);
    }
};

const getProductById = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const productId = Array.isArray(req.params.id)
            ? req.params.id[0]
            : req.params.id;
        if (!productId) {
            throw new ProductServiceError(400, "Product ID is required.");
        }

        const product = await productService.loadProductById(productId);

        res.status(200).json({
            success: true,
            data: product,
        });
    } catch (error) {
        next(error);
    }
};

const getManagerProducts = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const assignedStoreId = res.locals.assignedStoreId as
            | ObjectId
            | undefined;
        if (!assignedStoreId) {
            throw new ProductServiceError(
                403,
                "No store is assigned to your account.",
            );
        }

        const search =
            typeof req.query.search === "string" ? req.query.search : undefined;

        const categoryId =
            typeof req.query.categoryId === "string" && req.query.categoryId.trim()
                ? req.query.categoryId.trim()
                : undefined;

        const rawStockState =
            typeof req.query.stockState === "string" && req.query.stockState.trim()
                ? req.query.stockState.trim()
                : undefined;

        if (
            rawStockState &&
            !VALID_STOCK_STATES.has(rawStockState as StockAvailability)
        ) {
            throw new ProductServiceError(400, "Invalid stockState filter.");
        }

        const page = parsePositiveInt(req.query.page, 1);
        const limit = parsePositiveInt(req.query.limit, 12, 50);

        const result = await productService.loadManagerProducts(assignedStoreId, {
            search,
            categoryId,
            stockState: rawStockState as StockAvailability | undefined,
            page,
            limit,
        });

        res.status(200).json({
            success: true,
            data: result.products,
            meta: result.meta,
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

const updateProduct = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const productId = Array.isArray(req.params.id)
            ? req.params.id[0]
            : req.params.id;
        if (!productId) {
            throw new ProductServiceError(400, "Product ID is required.");
        }

        const body = req.body;
        if (!body || typeof body !== "object" || Array.isArray(body)) {
            throw new ProductServiceError(400, "Invalid request body.");
        }

        const assignedStoreId = res.locals.assignedStoreId as ObjectId | undefined;
        if (!assignedStoreId) {
            throw new ProductServiceError(403, "No store is assigned to your account.");
        }

        const product = await productService.updateManagerProduct(
            productId,
            assignedStoreId,
            body as UpdateProductInput,
        );

        res.status(200).json({
            success: true,
            message: "Product updated successfully.",
            data: product,
        });
    } catch (error) {
        next(error);
    }
};

const deleteProduct = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const productId = Array.isArray(req.params.id)
            ? req.params.id[0]
            : req.params.id;
        if (!productId) {
            throw new ProductServiceError(400, "Product ID is required.");
        }

        const assignedStoreId = res.locals.assignedStoreId as ObjectId | undefined;
        if (!assignedStoreId) {
            throw new ProductServiceError(403, "No store is assigned to your account.");
        }

        await productService.softDeleteManagerProduct(productId, assignedStoreId);

        res.status(200).json({
            success: true,
            message: "Product deleted successfully.",
        });
    } catch (error) {
        next(error);
    }
};

export const ProductController = {
    getAllProducts,
    getProductById,
    getManagerProducts,
    createProduct,
    updateProduct,
    deleteProduct,
};
