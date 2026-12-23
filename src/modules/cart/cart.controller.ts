import type { NextFunction, Request, Response } from "express";
import type { AddCartItemInput, UpdateCartItemInput } from "./cart.model.ts";
import cartService, { CartServiceError } from "./cart.service.ts";

const getCart = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const customerId = String(res.locals.user?.id ?? "");
        const cart = await cartService.loadCustomerCart(customerId);

        res.status(200).json({
            success: true,
            data: cart,
        });
    } catch (error) {
        next(error);
    }
};

const addCartItem = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const body = req.body;
        if (!body || typeof body !== "object" || Array.isArray(body)) {
            throw new CartServiceError(400, "Invalid request body.");
        }

        const customerId = String(res.locals.user?.id ?? "");
        const cart = await cartService.addCartItem(
            customerId,
            body as AddCartItemInput,
        );

        res.status(200).json({
            success: true,
            message: "Cart updated successfully.",
            data: cart,
        });
    } catch (error) {
        next(error);
    }
};

const updateCartItem = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const productId = Array.isArray(req.params.productId)
            ? req.params.productId[0]
            : req.params.productId;
        if (!productId) {
            throw new CartServiceError(400, "Product ID is required.");
        }

        const body = req.body;
        if (!body || typeof body !== "object" || Array.isArray(body)) {
            throw new CartServiceError(400, "Invalid request body.");
        }

        const customerId = String(res.locals.user?.id ?? "");
        const cart = await cartService.updateCartItemQty(
            customerId,
            productId,
            body as UpdateCartItemInput,
        );

        res.status(200).json({
            success: true,
            message: "Cart updated successfully.",
            data: cart,
        });
    } catch (error) {
        next(error);
    }
};

const removeCartItem = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const productId = Array.isArray(req.params.productId)
            ? req.params.productId[0]
            : req.params.productId;
        if (!productId) {
            throw new CartServiceError(400, "Product ID is required.");
        }

        const customerId = String(res.locals.user?.id ?? "");
        const cart = await cartService.removeCartItem(customerId, productId);

        res.status(200).json({
            success: true,
            message: "Item removed from cart.",
            data: cart,
        });
    } catch (error) {
        next(error);
    }
};

export const CartController = {
    getCart,
    addCartItem,
    updateCartItem,
    removeCartItem,
};
