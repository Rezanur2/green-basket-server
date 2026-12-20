import type { NextFunction, Request, Response } from "express";
import productService from "./product.service.ts";

const getAllProducts = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const products = await productService.loadAllProducts();
        
        res.status(200).json({
            success: true,
            data: products,
        });
    } catch (error) {
        next(error);
    }
};

export const ProductController = {
    getAllProducts,
}