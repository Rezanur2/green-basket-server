import type { NextFunction, Request, Response } from "express";
import {
    MongoNetworkError,
    MongoNotConnectedError,
    MongoServerSelectionError,
    MongoTopologyClosedError,
} from "mongodb";

function isDatabaseConnectivityError(err: unknown): boolean {
    if (
        err instanceof MongoServerSelectionError ||
        err instanceof MongoTopologyClosedError ||
        err instanceof MongoNetworkError ||
        err instanceof MongoNotConnectedError
    ) {
        return true;
    }

    if (err && typeof err === "object" && "name" in err) {
        const name = String((err as { name?: unknown }).name);
        return (
            name === "MongoServerSelectionError" ||
            name === "MongoTopologyClosedError" ||
            name === "MongoNetworkError" ||
            name === "MongoNetworkTimeoutError" ||
            name === "MongoNotConnectedError"
        );
    }

    return false;
}

const globalErrorHandler = (
    err: any,
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    if (res.headersSent) {
        return next(err);
    }

    if (isDatabaseConnectivityError(err)) {
        console.error("[DB Error]", err?.name ?? "DatabaseError");
        res.status(503).json({
            success: false,
            message: "Database temporarily unavailable. Please try again.",
            code: "DB_UNAVAILABLE",
        });
        return;
    }

    const hasExplicitStatus = typeof err?.statusCode === "number";
    const statusCode = hasExplicitStatus ? err.statusCode : 500;
    const message = hasExplicitStatus
        ? err.message || "Internal Server Error"
        : "Internal Server Error";

    if (statusCode >= 500) {
        console.error(
            "[Server Error]",
            statusCode,
            err?.name ?? "Error",
            hasExplicitStatus ? err?.message : "Unexpected internal error",
        );
    }

    res.status(statusCode).json({
        success: false,
        message,
        ...(err?.code ? { code: err.code } : {}),
        ...(Array.isArray(err?.warnings) ? { warnings: err.warnings } : {}),
        ...(err?.summary ? { summary: err.summary } : {}),
        ...(err?.activeCheckout ? { activeCheckout: err.activeCheckout } : {}),
    });
};

export default globalErrorHandler;