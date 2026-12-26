import type { ObjectId } from "mongodb";
import { db } from "../../config/db.ts";

export type UserRole = "CUSTOMER" | "MANAGER" | "ADMIN";
export type ManagerStatus = "PENDING" | "ACTIVE" | "DEACTIVATED" | null;

export interface UserRecord {
    _id: ObjectId;
    name: string;
    email: string;
    image?: string | null;
    phone?: string | null;
    address?: string | null;
    role?: UserRole;
    managerStatus?: ManagerStatus;
    assignedStoreId?: ObjectId | string | null;
    createdAt?: Date;
    updatedAt?: Date;
}

export interface PublicUser {
    id: string;
    name: string;
    email: string;
    image: string | null;
    phone: string;
    address: string;
    role: UserRole;
    managerStatus: ManagerStatus;
    assignedStoreId: string | null;
}

export interface UserListMeta {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    counts: {
        customers: number;
        managers: number;
        admins: number;
    };
}

export const userCollection = db.collection<UserRecord>("user");
