import { Router } from "express";
import { requireAuth, requireRole } from "../../middleware/auth.ts";
import { OrderController } from "./order.controller.ts";

export const adminOrderRouter = Router();

adminOrderRouter.use(requireAuth, requireRole("ADMIN"));

adminOrderRouter.post(
    "/:id/refund/retry",
    OrderController.retryAdminOrderRefund,
);
