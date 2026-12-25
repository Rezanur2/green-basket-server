import { Router } from "express";
import { requireAuth, requireRole } from "../../middleware/auth.ts";
import { OrderController } from "./order.controller.ts";

export const orderRouter = Router();

orderRouter.use(requireAuth);

orderRouter.post("/", requireRole("CUSTOMER"), OrderController.createOrder);

orderRouter.get(
    "/checkout/:checkoutId/payment-status",
    requireRole("CUSTOMER"),
    OrderController.getCheckoutPaymentStatus,
);

orderRouter.get(
    "/:id/payment-status",
    requireRole("CUSTOMER"),
    OrderController.getPaymentStatus,
);

orderRouter.post(
    "/:id/reconcile",
    requireRole("CUSTOMER", "ADMIN"),
    OrderController.reconcileOrder,
);