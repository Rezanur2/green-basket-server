import { Router } from "express";
import { requireAuth, requireRole } from "../../middleware/auth.ts";
import { UserController } from "./user.controller.ts";

export const userRouter = Router();

userRouter.get("/", requireAuth, requireRole("ADMIN"), UserController.getAllUsers);
userRouter.patch(
    "/:id/role",
    requireAuth,
    requireRole("ADMIN"),
    UserController.updateUserRole,
);
