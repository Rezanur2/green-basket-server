import { Router } from "express";
import paymentController from "./payment.controller.ts";
import { requireAuth, requireRole } from "../../middleware/auth.ts";

export const paymentRouter = Router();
export const adminTransactionRouter = Router();

paymentRouter.get(
    "/",
    requireAuth,
    requireRole("ADMIN"),
    paymentController.getAllPayments,
);

adminTransactionRouter.get(
    "/",
    requireAuth,
    requireRole("ADMIN"),
    paymentController.getAdminTransactions,
);
