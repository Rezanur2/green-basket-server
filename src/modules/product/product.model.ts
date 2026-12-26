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
    additionalImages?: string[];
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
    additionalImages?: string[];
    priceMinor: number;
    discountPriceMinor?: number | null;
    stock: number;
}

export type UpdateProductInput = Partial<CreateProductInput>;

export interface ProductInfo {
    id: string;
    storeId: string;
    categoryId: string;
    name: string;
    description: string;
    unit: string;
    imageUrl: string;
    additionalImages: string[];
    priceMinor: number;
    discountPriceMinor: number | null;
    effectivePriceMinor: number;
    stock: number;
    createdAt: string;
    updatedAt: string;
}

export interface ProductResponse extends ProductInfo {
    createdBy: string;
    isDeleted: boolean;
}

export type StockAvailability = "OUT_OF_STOCK" | "LOW_STOCK" | "AVAILABLE";

export interface ManagerProductResponse extends ProductInfo {
    categoryName: string;
    categoryIsActive: boolean;
    availability: StockAvailability;
}

export interface ProductStoreSummary {
    id: string;
    name: string;
    logoUrl: string;
    address: string;
    phone: string;
}

export interface ProductDetailsResponse extends ProductInfo {
    categoryName: string;
    storeName: string;
    store: ProductStoreSummary;
    availability: StockAvailability;
}

export interface LoadManagerProductsQuery {
    search?: string;
    categoryId?: string;
    stockState?: StockAvailability;
    page: number;
    limit: number;
}

export interface ManagerProductCategoryOption {
    id: string;
    name: string;
    isActive: boolean;
}

export interface ManagerProductCounts {
    total: number;
    available: number;
    lowStock: number;
    outOfStock: number;
}

export interface ManagerProductListMeta {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    counts: ManagerProductCounts;
    categories: ManagerProductCategoryOption[];
}

export interface LoadAdminProductsQuery {
    storeId?: string;
    categoryId?: string;
    isDeleted?: boolean;
    stockState?: StockAvailability;
    search?: string;
    page: number;
    limit: number;
}

export interface AdminProductResponse extends ProductResponse {
    storeName: string;
    storeIsActive: boolean;
    categoryName: string;
    categoryIsActive: boolean;
    availability: StockAvailability;
}

export interface AdminProductListMeta {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
}

export const productCollection =
    db.collection<Omit<ProductRecord, "_id">>("products");