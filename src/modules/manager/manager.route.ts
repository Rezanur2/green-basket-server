import { Router } from "express";
import { requireAuth, requireRole } from "../../middleware/auth.ts";
import { ManagerController } from "./manager.controller.ts";

export const managerRouter = Router();

managerRouter.get(
    "/",
    requireAuth,
    requireRole("ADMIN"),
    ManagerController.getAdminManagers,
);
managerRouter.patch(
    "/:id",
    requireAuth,
    requireRole("ADMIN"),
    ManagerController.updateAdminManager,
);
