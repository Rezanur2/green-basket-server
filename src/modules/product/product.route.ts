import { Router } from "express";
import { requireActiveManager, requireAuth } from "../../middleware/auth.ts";
import { ProductController } from "./product.controller.ts";

export const productRouter = Router();
export const managerProductRouter = Router();

productRouter.get("/", ProductController.getAllProducts);
productRouter.get("/:id", requireAuth, ProductController.getProductById);

managerProductRouter.use(requireAuth, requireActiveManager);
managerProductRouter.get("/", ProductController.getManagerProducts);
managerProductRouter.post("/", ProductController.createProduct);
managerProductRouter.patch("/:id", ProductController.updateProduct);
managerProductRouter.delete("/:id", ProductController.deleteProduct);
