import type { ObjectId } from "mongodb";
import { db } from "../../config/db.ts";

export interface StoreRecord {
    _id: ObjectId;
    name: string;
    slug: string;
    logoUrl: string;
    description: string;
    address: string;
    phone: string;
    isActive: boolean;
    createdBy: ObjectId;
    createdAt: Date;
    updatedAt: Date;
}

export interface StoreResponse {
    id: string;
    name: string;
    slug: string;
    logoUrl: string;
    description: string;
    address: string;
    phone: string;
    isActive: boolean;
    createdBy: string;
    createdAt: string;
    updatedAt: string;
}

export interface CreateStoreInput {
    name: string;
    logoUrl: string;
    description: string;
    address: string;
    phone: string;
}

export interface UpdateStoreInput {
    name?: string;
    logoUrl?: string;
    description?: string;
    address?: string;
    phone?: string;
    isActive?: boolean;
}

export interface StoreListMeta {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    counts: {
        total: number;
        active: number;
        inactive: number;
    };
}

export const storeCollection =
    db.collection<Omit<StoreRecord, "_id">>("stores");
