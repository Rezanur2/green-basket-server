import type { ObjectId } from "mongodb";
import { db } from "../../config/db.ts";

export interface Product {
    _id?: ObjectId;
    storeId: ObjectId;
    categoryId: ObjectId;
    name: string;
    description: string;
    unit: string;
    imageUrl: string;
    priceMinor: number;
    discountPriceMinor: number | null;
    stock: number;
    effectivePriceMinor: number;
    isFeatured: boolean;
    isDeleted: boolean;
    createdAt: Date;
    updatedAt: Date;
}

export const productCollection = db.collection<Product>('products')