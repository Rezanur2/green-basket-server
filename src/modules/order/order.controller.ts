import type { NextFunction, Request, Response } from "express";
import type { CreateOrderInput } from "./order.model.ts";
import orderService, { OrderServiceError } from "./order.service.ts";

const createOrder = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const body = req.body;

        if (!body || typeof body !== "object" || Array.isArray(body)) {
            throw new OrderServiceError(400, "Invalid request body.");
        }

        const customerId = String(res.locals.user?.id ?? "");

        const result = await orderService.createOrder(
            customerId,
            body as CreateOrderInput,
        );

        res.status(result.reused ? 200 : 201).json({
            success: true,
            message: "Order placed successfully.",
            data: result.data,
        });
    } catch (error) {
        next(error);
    }
};

const getPaymentStatus = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const customerId = String(res.locals.user?.id ?? "");
        const orderId = String(req.params.id ?? "");
        const checkoutId =
            typeof req.query.checkoutId === "string"
                ? req.query.checkoutId
                : undefined;

        const data = await orderService.getOrderPaymentStatus(
            customerId,
            orderId,
            checkoutId,
        );

        res.status(200).json({
            success: true,
            data,
        });
    } catch (error) {
        next(error);
    }
};

const getCheckoutPaymentStatus = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const customerId = String(res.locals.user?.id ?? "");
        const checkoutId = String(req.params.checkoutId ?? "");

        const data = await orderService.getCheckoutPaymentStatus(
            customerId,
            checkoutId,
        );

        res.status(200).json({
            success: true,
            data,
        });
    } catch (error) {
        next(error);
    }
};

const reconcileOrder = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const actor = {
            id: String(res.locals.user?.id ?? ""),
            role: String(res.locals.user?.role ?? ""),
        };
        const orderId = String(req.params.id ?? "");

        const data = await orderService.reconcileOrderGroup(actor, orderId);

        res.status(200).json({
            success: true,
            data,
        });
    } catch (error) {
        next(error);
    }
};

export const OrderController = {
    createOrder,
    getPaymentStatus,
    getCheckoutPaymentStatus,
    reconcileOrder,
};