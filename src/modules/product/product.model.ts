import type { ObjectId } from "mongodb";
import { db } from "../../config/db.ts";

export interface ProductRecord {
    _id: ObjectId;
    storeId: ObjectId;
    categoryId: ObjectId;
    createdBy: ObjectId;
    name: string;
    description: string;
    unit: string;
    imageUrl: string;
    priceMinor: number;
    discountPriceMinor: number | null;
    effectivePriceMinor: number;
    stock: number;
    isDeleted: boolean;
    createdAt: Date;
    updatedAt: Date;
}

export interface CreateProductInput {
    categoryId: string;
    name: string;
    description: string;
    unit: string;
    imageUrl: string;
    priceMinor: number;
    discountPriceMinor?: number | null;
    stock: number;
}

export interface ProductResponse {
    id: string;
    storeId: string;
    categoryId: string;
    createdBy: string;
    name: string;
    description: string;
    unit: string;
    imageUrl: string;
    priceMinor: number;
    discountPriceMinor: number | null;
    effectivePriceMinor: number;
    stock: number;
    isDeleted: boolean;
    createdAt: string;
    updatedAt: string;
}

export const productCollection =
    db.collection<Omit<ProductRecord, "_id">>("products");