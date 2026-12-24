import { Router } from "express";
import paymentController from "./payment.controller.ts";
import { requireAuth, requireRole } from "../../middleware/auth.ts";

export const paymentRouter = Router();

paymentRouter.get(
    "/",
    requireAuth,
    requireRole("ADMIN"),
    paymentController.getAllPayments,
);