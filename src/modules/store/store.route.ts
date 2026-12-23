import { Router } from "express";
import { requireAuth, requireRole } from "../../middleware/auth.ts";
import { StoreController } from "./store.controller.ts";

export const storeRouter = Router();
export const publicStoreRouter = Router();

publicStoreRouter.get("/", StoreController.getPublicStores);

storeRouter.get(
    "/",
    requireAuth,
    requireRole("ADMIN"),
    StoreController.getAdminStores,
);
storeRouter.post(
    "/",
    requireAuth,
    requireRole("ADMIN"),
    StoreController.createStore,
);
storeRouter.patch(
    "/:id",
    requireAuth,
    requireRole("ADMIN"),
    StoreController.updateStore,
);
