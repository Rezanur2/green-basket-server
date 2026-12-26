import { Router } from "express";
import { requireAuth, requireRole } from "../../middleware/auth.ts";
import { UserController } from "./user.controller.ts";

export const userRouter = Router();
export const meRouter = Router();

meRouter.get("/me", requireAuth, UserController.getMe);
meRouter.patch("/me", requireAuth, UserController.updateMe);

userRouter.get("/", requireAuth, requireRole("ADMIN"), UserController.getAllUsers);
userRouter.patch(
    "/:id/role",
    requireAuth,
    requireRole("ADMIN"),
    UserController.updateUserRole,
);
