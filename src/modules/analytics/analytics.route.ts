import { Router } from "express";
import {
    requireAssignedManagerForOrders,
    requireAuth,
    requireRole,
} from "../../middleware/auth.ts";
import { AnalyticsController } from "./analytics.controller.ts";

const router = Router();

router.get(
    "/customer",
    requireAuth,
    requireRole("CUSTOMER"),
    AnalyticsController.getCustomerAnalytics,
);

router.get(
    "/manager",
    requireAuth,
    requireAssignedManagerForOrders,
    AnalyticsController.getManagerAnalytics,
);

router.get(
    "/admin",
    requireAuth,
    requireRole("ADMIN"),
    AnalyticsController.getAdminAnalytics,
);

export const analyticsRouter = router;
