import { ProductController } from "./product.controller.ts";
import { Router } from "express";

export const productRouter = Router()

productRouter.get("/", ProductController.getAllProducts);
