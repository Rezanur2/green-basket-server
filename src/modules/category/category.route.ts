import { Router } from "express";
import { requireAuth, requireRole } from "../../middleware/auth.ts";
import { CategoryController } from "./category.controller.ts";

export const publicCategoryRouter = Router();
export const adminCategoryRouter = Router();

publicCategoryRouter.get("/", CategoryController.getPublicCategories);

adminCategoryRouter.use(requireAuth, requireRole("ADMIN"));

adminCategoryRouter.get("/", CategoryController.getAdminCategories);
adminCategoryRouter.post("/", CategoryController.createCategory);
adminCategoryRouter.patch("/:id", CategoryController.updateCategory);
adminCategoryRouter.delete("/:id", CategoryController.deleteCategory);
