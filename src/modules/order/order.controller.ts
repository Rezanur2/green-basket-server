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

export const OrderController = {
    createOrder,
};