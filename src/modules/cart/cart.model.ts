import type { ObjectId } from "mongodb";
import { db } from "../../config/db.ts";

export interface CartItemRecord {
    productId: ObjectId;
    qty: number;
    addedAt: Date;
}

export interface CartRecord {
    _id: ObjectId;
    customerId: ObjectId;
    storeId: ObjectId | null;
    items: CartItemRecord[];
    updatedAt: Date;
}

export interface AddCartItemInput {
    productId: string;
    qty: number;
    replaceCart?: boolean;
}

export interface UpdateCartItemInput {
    qty: number;
}

export interface CartItemResponse {
    productId: string;
    name: string;
    imageUrl: string;
    unit: string;
    storeId: string;
    storeName: string;
    priceMinor: number;
    discountPriceMinor: number | null;
    effectivePriceMinor: number;
    qty: number;
    stock: number;
    lineTotalMinor: number;
    lineDiscountMinor: number;
    isAvailable: boolean;
}

export interface CartWarning {
    productId: string;
    code: "UNAVAILABLE" | "INSUFFICIENT_STOCK";
    message: string;
    availableStock: number;
}

export interface CartResponse {
    id: string | null;
    storeId: string | null;
    storeName: string | null;
    items: CartItemResponse[];
    totalQty: number;
    subtotalMinor: number;
    discountMinor: number;
    totalMinor: number;
    warnings: CartWarning[];
    updatedAt: string | null;
}

export const cartCollection =
    db.collection<Omit<CartRecord, "_id">>("carts");
