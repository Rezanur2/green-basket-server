import { Router } from "express";
import { requireAuth, requireRole } from "../../middleware/auth.ts";
import { StoreController } from "./store.controller.ts";

export const storeRouter = Router();

storeRouter.post(
    "/",
    requireAuth,
    requireRole("ADMIN"),
    StoreController.createStore,
);
