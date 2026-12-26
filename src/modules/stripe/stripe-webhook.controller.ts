import type { NextFunction, Request, Response } from "express";
import {
    handleStripeWebhook,
    WebhookVerificationError,
} from "./stripe-webhook.service.ts";

const handleWebhook = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        if (!Buffer.isBuffer(req.body)) {
            throw new WebhookVerificationError(
                400,
                "Webhook raw body is required.",
            );
        }

        const signatureHeader = req.headers["stripe-signature"];
        const signature =
            typeof signatureHeader === "string" ? signatureHeader : undefined;

        const result = await handleStripeWebhook(req.body, signature);
        res.status(200).json(result);
    } catch (error) {
        if (error instanceof WebhookVerificationError) {
            res.status(error.statusCode).json({
                success: false,
                message: error.message,
            });
            return;
        }
        next(error);
    }
};

export const StripeWebhookController = {
    handleWebhook,
};
