import { Router } from "express";
import {
    requireAssignedManagerForOrders,
    requireAuth,
} from "../../middleware/auth.ts";
import { OrderController } from "./order.controller.ts";

export const managerOrderRouter = Router();

managerOrderRouter.use(requireAuth, requireAssignedManagerForOrders);

managerOrderRouter.get("/", OrderController.getManagerOrders);
managerOrderRouter.patch("/:id/status", OrderController.updateManagerOrderStatus);
