import type { ObjectId } from "mongodb";
import { db } from "../../config/db.ts";

export interface CategoryRecord {
    _id: ObjectId;
    name: string;
    slug: string;
    isActive: boolean;
    lastReferencedAt?: Date;
    createdAt: Date;
    updatedAt: Date;
}

export interface CategoryResponse {
    id: string;
    name: string;
    slug: string;
    isActive: boolean;
    createdAt: string;
    updatedAt: string;
}

export const categoryCollection =
    db.collection<Omit<CategoryRecord, "_id">>("categories");
