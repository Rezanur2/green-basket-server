import type { NextFunction, Request, Response } from "express";
import type { ObjectId } from "mongodb";
import analyticsService from "./analytics.service.ts";

const getCustomerAnalytics = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const customerId = String(res.locals.user?.id ?? "");
        const data = await analyticsService.getCustomerAnalytics(customerId);

        res.status(200).json({
            success: true,
            data,
        });
    } catch (error) {
        next(error);
    }
};

const getManagerAnalytics = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const assignedStoreId = res.locals.assignedStoreId as ObjectId;
        const data = await analyticsService.getManagerAnalytics(assignedStoreId);

        res.status(200).json({
            success: true,
            data,
        });
    } catch (error) {
        next(error);
    }
};

const getAdminAnalytics = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const data = await analyticsService.getAdminAnalytics();

        res.status(200).json({
            success: true,
            data,
        });
    } catch (error) {
        next(error);
    }
};

export const AnalyticsController = {
    getCustomerAnalytics,
    getManagerAnalytics,
    getAdminAnalytics,
};
