import type { ManagerStatus } from "../user/user.model.ts";

export type ValidManagerStatus = "PENDING" | "ACTIVE" | "DEACTIVATED";

export interface AssignedStoreSummary {
    id: string;
    name: string;
    slug: string;
    isActive: boolean;
}

export interface AdminManagerResponse {
    id: string;
    name: string;
    email: string;
    image: string | null;
    role: "MANAGER";
    managerStatus: ManagerStatus;
    assignedStoreId: string | null;
    assignedStore: AssignedStoreSummary | null;
}

export interface ManagerListMeta {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    counts: {
        total: number;
        pending: number;
        active: number;
        deactivated: number;
    };
}

export interface LoadManagersQuery {
    search?: string;
    managerStatus?: ValidManagerStatus;
    page: number;
    limit: number;
}

export interface UpdateManagerInput {
    managerStatus?: ValidManagerStatus;
    assignedStoreId?: string | null;
}
