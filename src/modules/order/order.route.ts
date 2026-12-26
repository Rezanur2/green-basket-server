import { Router } from "express";
import { requireAuth, requireRole } from "../../middleware/auth.ts";
import { OrderController } from "./order.controller.ts";

export const orderRouter = Router();

orderRouter.use(requireAuth);

orderRouter.post("/", requireRole("CUSTOMER"), OrderController.createOrder);

orderRouter.get("/me", requireRole("CUSTOMER"), OrderController.getMyOrders);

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

orderRouter.get(
    "/:id",
    requireRole("CUSTOMER", "MANAGER", "ADMIN"),
    OrderController.getOrderById,
);

orderRouter.post(
    "/:id/cancel",
    requireRole("CUSTOMER"),
    OrderController.cancelCustomerOrder,
);

orderRouter.post(
    "/:id/reconcile",
    requireRole("CUSTOMER", "ADMIN"),
    OrderController.reconcileOrder,
);