import type { NextFunction, Request, Response } from "express"

const globalErrorHandler = (err: any, req: Request, res: Response, next: NextFunction) => {
    const statusCode = err.statusCode || 500;
    const message = err.message || 'Internal Server Error';
    res.status(statusCode).json({
        success: false,
        message,
        ...(err.code ? { code: err.code } : {}),
        ...(Array.isArray(err.warnings)
            ? { warnings: err.warnings }
            : {}),
        ...(err.summary ? { summary: err.summary } : {}),
        ...(err.activeCheckout
            ? { activeCheckout: err.activeCheckout }
            : {}),
    })
}

export default globalErrorHandler;