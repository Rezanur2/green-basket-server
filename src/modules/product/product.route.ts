import { Router } from "express";
import {
    requireActiveManager,
    requireAuth,
    requireRole,
} from "../../middleware/auth.ts";
import { ProductController } from "./product.controller.ts";

export const productRouter = Router();
export const managerProductRouter = Router();
export const adminProductRouter = Router();

productRouter.get("/", ProductController.getAllProducts);
productRouter.get("/:id", requireAuth, ProductController.getProductById);

managerProductRouter.use(requireAuth, requireActiveManager);
managerProductRouter.get("/", ProductController.getManagerProducts);
managerProductRouter.post("/", ProductController.createProduct);
managerProductRouter.patch("/:id", ProductController.updateProduct);
managerProductRouter.delete("/:id", ProductController.deleteProduct);

adminProductRouter.use(requireAuth, requireRole("ADMIN"));
adminProductRouter.get("/", ProductController.getAdminProducts);
