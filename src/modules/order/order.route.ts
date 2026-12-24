import { Router } from "express";
import { requireAuth, requireRole } from "../../middleware/auth.ts";
import { OrderController } from "./order.controller.ts";

export const orderRouter = Router();

orderRouter.use(requireAuth, requireRole("CUSTOMER"));

orderRouter.post("/", OrderController.createOrder);