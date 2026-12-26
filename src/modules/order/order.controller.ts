import type { NextFunction, Request, Response } from "express";
import { ObjectId } from "mongodb";
import type { CreateOrderInput, OrderStatus } from "./order.model.ts";
import { authorizeAndExecuteAdminRefundRetry } from "../stripe/stripe-refund.service.ts";
import orderCancellationService from "./order-cancellation.service.ts";
import orderFulfillmentService from "./order-fulfillment.service.ts";
import orderQueryService, {
    VALID_ORDER_STATUSES,
} from "./order-query.service.ts";
import orderService, { OrderServiceError } from "./order.service.ts";

function parsePositiveInt(value: unknown, defaultValue: number, max?: number) {
    if (value === undefined) return defaultValue;
    if (typeof value !== "string") {
        throw new OrderServiceError(400, "Invalid pagination parameter.");
    }
    const trimmed = value.trim();
    if (!trimmed) return defaultValue;
    if (!/^\d+$/.test(trimmed)) {
        throw new OrderServiceError(400, "Invalid pagination parameter.");
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new OrderServiceError(400, "Invalid pagination parameter.");
    }
    return max ? Math.min(parsed, max) : parsed;
}

function parsePagination(query: Request["query"], defaultLimit = 10, maxLimit = 50) {
    const page = parsePositiveInt(query.page, 1);
    const limit = parsePositiveInt(query.limit, defaultLimit, maxLimit);
    const skip = (page - 1) * limit;
    if (!Number.isSafeInteger(skip) || skip < 0) {
        throw new OrderServiceError(400, "Invalid pagination parameter.");
    }
    return { page, limit };
}

function parseOrderStatusFilter(value: unknown): OrderStatus | undefined {
    if (value === undefined || value === "") return undefined;
    if (typeof value !== "string") {
        throw new OrderServiceError(400, "Invalid order status filter.");
    }
    const normalized = value.trim().toUpperCase();
    if (!normalized || normalized === "ALL") {
        return undefined;
    }
    if (!VALID_ORDER_STATUSES.includes(normalized as OrderStatus)) {
        throw new OrderServiceError(400, "Invalid order status filter.");
    }
    return normalized as OrderStatus;
}

function parseSearchQuery(value: unknown): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "string") {
        throw new OrderServiceError(400, "Invalid search parameter.");
    }
    const trimmed = value.trim();
    if (trimmed.length > 100) {
        throw new OrderServiceError(
            400,
            "Search query must be 100 characters or fewer.",
        );
    }
    return trimmed || undefined;
}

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

const getMyOrders = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const customerId = String(res.locals.user?.id ?? "");
        const { page, limit } = parsePagination(req.query, 10, 50);
        const status = parseOrderStatusFilter(req.query.status);
        const search = parseSearchQuery(req.query.search);

        const result = await orderQueryService.listCustomerOrders(customerId, {
            page,
            limit,
            status,
            search,
        });

        res.status(200).json({
            success: true,
            data: result.orders,
            meta: result.meta,
        });
    } catch (error) {
        next(error);
    }
};

const getManagerOrders = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const assignedStoreId = res.locals.assignedStoreId as
            | ObjectId
            | undefined;
        if (!assignedStoreId) {
            throw new OrderServiceError(
                403,
                "No store is assigned to your account.",
            );
        }

        const { page, limit } = parsePagination(req.query, 10, 50);
        const status = parseOrderStatusFilter(req.query.status);
        const search = parseSearchQuery(req.query.search);

        const result = await orderQueryService.listManagerOrders(
            assignedStoreId,
            {
                page,
                limit,
                status,
                search,
            },
        );

        res.status(200).json({
            success: true,
            data: result.orders,
            meta: result.meta,
        });
    } catch (error) {
        next(error);
    }
};

const getOrderById = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const data = await orderQueryService.getScopedOrderDetail(
            {
                id: String(res.locals.user?.id ?? ""),
                role: String(res.locals.user?.role ?? ""),
                managerStatus: res.locals.user?.managerStatus ?? null,
                assignedStoreId: res.locals.user?.assignedStoreId ?? null,
            },
            String(req.params.id ?? ""),
        );

        res.status(200).json({
            success: true,
            data,
        });
    } catch (error) {
        next(error);
    }
};

const updateManagerOrderStatus = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const assignedStoreId = res.locals.assignedStoreId as
            | ObjectId
            | undefined;
        if (!assignedStoreId) {
            throw new OrderServiceError(
                403,
                "No store is assigned to your account.",
            );
        }

        const body = req.body;
        if (!body || typeof body !== "object" || Array.isArray(body)) {
            throw new OrderServiceError(400, "Invalid request body.");
        }

        const { nextStatus, codCollected } = body as {
            nextStatus?: unknown;
            codCollected?: unknown;
        };

        if (typeof nextStatus !== "string" || !nextStatus.trim()) {
            throw new OrderServiceError(400, "nextStatus is required.");
        }

        if (codCollected !== undefined && typeof codCollected !== "boolean") {
            throw new OrderServiceError(
                400,
                "codCollected must be a boolean.",
            );
        }

        const data = await orderFulfillmentService.updateManagerOrderStatus(
            {
                id: String(res.locals.user?.id ?? ""),
                role: String(res.locals.user?.role ?? ""),
                managerStatus: res.locals.user?.managerStatus ?? null,
                assignedStoreId,
            },
            assignedStoreId,
            String(req.params.id ?? ""),
            {
                nextStatus,
                codCollected,
            },
        );

        res.status(200).json({
            success: true,
            message: "Order status updated successfully.",
            data,
        });
    } catch (error) {
        next(error);
    }
};

const cancelCustomerOrder = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const customerId = String(res.locals.user?.id ?? "");
        const data = await orderCancellationService.cancelCustomerOrder(
            customerId,
            String(req.params.id ?? ""),
        );

        res.status(200).json({
            success: true,
            message: "Order cancelled successfully.",
            data,
        });
    } catch (error) {
        next(error);
    }
};

const retryAdminOrderRefund = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const orderIdValue = String(req.params.id ?? "");
        if (!ObjectId.isValid(orderIdValue)) {
            throw new OrderServiceError(400, "Invalid order ID.");
        }

        const result = await authorizeAndExecuteAdminRefundRetry(
            new ObjectId(orderIdValue),
        );

        const data = await orderQueryService.getScopedOrderDetail(
            {
                id: String(res.locals.user?.id ?? ""),
                role: String(res.locals.user?.role ?? ""),
            },
            orderIdValue,
        );

        res.status(200).json({
            success: true,
            message: result.reconciledExisting
                ? "Existing Stripe refund reconciled."
                : "Refund retry processed.",
            data,
        });
    } catch (error) {
        next(error);
    }
};

export const OrderController = {
    createOrder,
    getMyOrders,
    getManagerOrders,
    updateManagerOrderStatus,
    cancelCustomerOrder,
    retryAdminOrderRefund,
    getOrderById,
    getPaymentStatus,
    getCheckoutPaymentStatus,
    reconcileOrder,
};