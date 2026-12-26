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
    if (value === undefined) return defaultValue;
    if (typeof value !== "string") {
        throw new ProductServiceError(400, "Invalid pagination parameter.");
    }
    const trimmed = value.trim();
    if (!trimmed) return defaultValue;
    if (!/^\d+$/.test(trimmed)) {
        throw new ProductServiceError(400, "Invalid pagination parameter.");
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new ProductServiceError(400, "Invalid pagination parameter.");
    }
    return max ? Math.min(parsed, max) : parsed;
}

const getAllProducts = async (req: Request, res: Response, next: NextFunction) => {
    try {
        let search: string | undefined;
        if (req.query.search !== undefined) {
            if (typeof req.query.search !== "string") {
                throw new ProductServiceError(400, "Invalid search parameter.");
            }
            const trimmed = req.query.search.trim();
            if (trimmed.length > 100) {
                throw new ProductServiceError(
                    400,
                    "Search query must be 100 characters or fewer.",
                );
            }
            if (trimmed) {
                search = trimmed;
            }
        }

        const page = parsePositiveInt(req.query.page, 1);
        const limit = parsePositiveInt(req.query.limit, 12, 50);

        const result = await productService.loadAllProducts({
            search,
            categoryId: req.query.categoryId,
            storeId: req.query.storeId,
            minPriceMinor: req.query.minPriceMinor,
            maxPriceMinor: req.query.maxPriceMinor,
            inStock: req.query.inStock,
            offers: req.query.offers,
            sort: req.query.sort,
            page,
            limit,
        });

        res.status(200).json({
            success: true,
            data: result.products,
            meta: {
                page: result.page,
                limit: result.limit,
                total: result.total,
                totalPages: result.totalPages,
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

const getAdminProducts = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        let storeId: string | undefined;
        if (req.query.storeId !== undefined) {
            if (typeof req.query.storeId !== "string") {
                throw new ProductServiceError(400, "Invalid storeId filter.");
            }
            const trimmed = req.query.storeId.trim();
            if (trimmed && trimmed.toUpperCase() !== "ALL") {
                storeId = trimmed;
            }
        }

        let categoryId: string | undefined;
        if (req.query.categoryId !== undefined) {
            if (typeof req.query.categoryId !== "string") {
                throw new ProductServiceError(400, "Invalid categoryId filter.");
            }
            const trimmed = req.query.categoryId.trim();
            if (trimmed && trimmed.toUpperCase() !== "ALL") {
                categoryId = trimmed;
            }
        }

        let isDeleted: boolean | undefined;
        if (req.query.isDeleted !== undefined && req.query.isDeleted !== "") {
            if (typeof req.query.isDeleted !== "string") {
                throw new ProductServiceError(400, "Invalid isDeleted filter.");
            }
            const normalized = req.query.isDeleted.trim().toLowerCase();
            if (normalized === "true") {
                isDeleted = true;
            } else if (normalized === "false") {
                isDeleted = false;
            } else if (normalized && normalized !== "all") {
                throw new ProductServiceError(400, "Invalid isDeleted filter.");
            }
        }

        let stockState: StockAvailability | undefined;
        if (req.query.stockState !== undefined && req.query.stockState !== "") {
            if (typeof req.query.stockState !== "string") {
                throw new ProductServiceError(400, "Invalid stockState filter.");
            }
            const normalized = req.query.stockState.trim().toUpperCase();
            if (normalized && normalized !== "ALL") {
                if (!VALID_STOCK_STATES.has(normalized as StockAvailability)) {
                    throw new ProductServiceError(400, "Invalid stockState filter.");
                }
                stockState = normalized as StockAvailability;
            }
        }

        let search: string | undefined;
        if (req.query.search !== undefined) {
            if (typeof req.query.search !== "string") {
                throw new ProductServiceError(400, "Invalid search parameter.");
            }
            const trimmed = req.query.search.trim();
            if (trimmed.length > 100) {
                throw new ProductServiceError(
                    400,
                    "Search query must be 100 characters or fewer.",
                );
            }
            if (trimmed) {
                search = trimmed;
            }
        }

        const page = parsePositiveInt(req.query.page, 1);
        const limit = parsePositiveInt(req.query.limit, 12, 50);

        const result = await productService.loadAdminProducts({
            storeId,
            categoryId,
            isDeleted,
            stockState,
            search,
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

export const ProductController = {
    getAllProducts,
    getProductById,
    getManagerProducts,
    getAdminProducts,
    createProduct,
    updateProduct,
    deleteProduct,
};
