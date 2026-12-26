import type { NextFunction, Request, Response } from "express";
import aiService, { AiServiceError } from "./ai.service.ts";

const askAssistant = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const data = await aiService.askGroceryAssistant(req.body);

        res.status(200).json({
            success: true,
            data,
        });
    } catch (error) {
        if (error instanceof AiServiceError) {
            res.status(error.statusCode).json({
                success: false,
                message: error.message,
            });
            return;
        }
        next(error);
    }
};

export const AiController = {
    askAssistant,
};
