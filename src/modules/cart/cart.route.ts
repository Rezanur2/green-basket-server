import { Router } from "express";
import { requireAuth, requireRole } from "../../middleware/auth.ts";
import { CartController } from "./cart.controller.ts";

export const cartRouter = Router();

cartRouter.use(requireAuth, requireRole("CUSTOMER"));

cartRouter.get("/", CartController.getCart);
cartRouter.post("/items", CartController.addCartItem);
cartRouter.patch("/items/:productId", CartController.updateCartItem);
cartRouter.delete("/items/:productId", CartController.removeCartItem);
