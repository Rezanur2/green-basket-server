import type { ObjectId } from "mongodb";

export interface Product {
    _id?: ObjectId;
    storeId: string;
    // storeId: ObjectId;
    categoryId: string;
    // categoryId: ObjectId;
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
    createdAt: string;
    // createdAt: Date;
    updatedAt: string;
    // updatedAt: Date;
}