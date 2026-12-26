import type { NextFunction, Request, Response } from "express";
import type { PaymentStatus, PaymentType } from "./payment.model.ts";
import paymentService, {
    PaymentServiceError,
    VALID_PAYMENT_STATUSES,
    VALID_PAYMENT_TYPES,
} from "./payment.service.ts";

function parsePositiveInt(value: unknown, defaultValue: number, max?: number) {
    if (value === undefined) return defaultValue;
    if (typeof value !== "string") {
        throw new PaymentServiceError(400, "Invalid pagination parameter.");
    }
    const trimmed = value.trim();
    if (!trimmed) return defaultValue;
    if (!/^\d+$/.test(trimmed)) {
        throw new PaymentServiceError(400, "Invalid pagination parameter.");
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new PaymentServiceError(400, "Invalid pagination parameter.");
    }
    return max ? Math.min(parsed, max) : parsed;
}

function parsePaymentStatusFilter(value: unknown): PaymentStatus | undefined {
    if (value === undefined || value === "") return undefined;
    if (typeof value !== "string") {
        throw new PaymentServiceError(400, "Invalid payment status filter.");
    }
    const normalized = value.trim().toUpperCase();
    if (!normalized || normalized === "ALL") {
        return undefined;
    }
    if (!VALID_PAYMENT_STATUSES.includes(normalized as PaymentStatus)) {
        throw new PaymentServiceError(400, "Invalid payment status filter.");
    }
    return normalized as PaymentStatus;
}

function parsePaymentTypeFilter(value: unknown): PaymentType | undefined {
    if (value === undefined || value === "") return undefined;
    if (typeof value !== "string") {
        throw new PaymentServiceError(400, "Invalid payment type filter.");
    }
    const normalized = value.trim().toUpperCase();
    if (!normalized || normalized === "ALL") {
        return undefined;
    }
    if (!VALID_PAYMENT_TYPES.includes(normalized as PaymentType)) {
        throw new PaymentServiceError(400, "Invalid payment type filter.");
    }
    return normalized as PaymentType;
}

function parseSearchQuery(value: unknown): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "string") {
        throw new PaymentServiceError(400, "Invalid search parameter.");
    }
    const trimmed = value.trim();
    if (trimmed.length > 100) {
        throw new PaymentServiceError(
            400,
            "Search query must be 100 characters or fewer.",
        );
    }
    return trimmed || undefined;
}

const getAllPayments = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const payments = await paymentService.loadAllPayments();
        res.status(200).json({
            success: true,
            data: payments,
        });
    } catch (error) {
        next(error);
    }
};

const getAdminTransactions = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const page = parsePositiveInt(req.query.page, 1);
        const limit = parsePositiveInt(req.query.limit, 10, 50);
        const status = parsePaymentStatusFilter(req.query.status);
        const type = parsePaymentTypeFilter(req.query.type);
        const search = parseSearchQuery(req.query.search);

        const result = await paymentService.listAdminTransactions({
            page,
            limit,
            status,
            type,
            search,
        });

        res.status(200).json({
            success: true,
            data: result.transactions,
            meta: result.meta,
        });
    } catch (error) {
        next(error);
    }
};

export default {
    getAllPayments,
    getAdminTransactions,
};
