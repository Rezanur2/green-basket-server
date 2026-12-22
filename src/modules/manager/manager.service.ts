import { ObjectId, type Filter } from "mongodb";
import { storeCollection } from "../store/store.model.ts";
import { userCollection, type UserRecord } from "../user/user.model.ts";
import type {
    AdminManagerResponse,
    AssignedStoreSummary,
    LoadManagersQuery,
    ManagerListMeta,
    UpdateManagerInput,
} from "./manager.model.ts";

export class ManagerServiceError extends Error {
    statusCode: number;

    constructor(statusCode: number, message: string) {
        super(message);
        this.statusCode = statusCode;
    }
}

const MANAGER_PROJECTION = {
    name: 1,
    email: 1,
    image: 1,
    role: 1,
    managerStatus: 1,
    assignedStoreId: 1,
} as const;

function escapeRegex(value: string) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function toManagerResponse(
    user: UserRecord,
    storeMap: Map<string, AssignedStoreSummary>,
): AdminManagerResponse {
    const storeId = user.assignedStoreId
        ? user.assignedStoreId.toString()
        : null;

    return {
        id: user._id.toString(),
        name: user.name,
        email: user.email,
        image: user.image ?? null,
        role: "MANAGER",
        managerStatus: user.managerStatus ?? "PENDING",
        assignedStoreId: storeId,
        assignedStore: storeId ? (storeMap.get(storeId) ?? null) : null,
    };
}

const loadAdminManagers = async (
    query: LoadManagersQuery,
): Promise<{ managers: AdminManagerResponse[]; meta: ManagerListMeta }> => {
    const conditions: Filter<UserRecord>[] = [{ role: "MANAGER" }];

    if (query.managerStatus === "PENDING") {
        conditions.push({
            $or: [
                { managerStatus: "PENDING" },
                { managerStatus: null },
                { managerStatus: { $exists: false } },
            ],
        });
    } else if (query.managerStatus) {
        conditions.push({ managerStatus: query.managerStatus });
    }

    const search = query.search?.trim();
    if (search) {
        const pattern = new RegExp(escapeRegex(search), "i");
        conditions.push({ $or: [{ name: pattern }, { email: pattern }] });
    }

    const filter: Filter<UserRecord> =
        conditions.length === 1 ? conditions[0]! : { $and: conditions };

    const skip = (query.page - 1) * query.limit;

    const [managers, filteredTotal, total, active, deactivated] =
        await Promise.all([
            userCollection
                .find(filter, { projection: MANAGER_PROJECTION })
                .sort({ createdAt: -1, _id: -1 })
                .skip(skip)
                .limit(query.limit)
                .toArray(),
            userCollection.countDocuments(filter),
            userCollection.countDocuments({ role: "MANAGER" }),
            userCollection.countDocuments({
                role: "MANAGER",
                managerStatus: "ACTIVE",
            }),
            userCollection.countDocuments({
                role: "MANAGER",
                managerStatus: "DEACTIVATED",
            }),
        ]);

    const storeIds = managers
        .map((m) => m.assignedStoreId)
        .filter((id): id is ObjectId | string => Boolean(id))
        .map((id) => (typeof id === "string" ? id : id.toString()))
        .filter((id) => ObjectId.isValid(id))
        .map((id) => new ObjectId(id));

    const storeMap = new Map<string, AssignedStoreSummary>();
    if (storeIds.length > 0) {
        const stores = await storeCollection
            .find(
                { _id: { $in: storeIds } },
                { projection: { name: 1, slug: 1, isActive: 1 } },
            )
            .toArray();
        for (const store of stores) {
            storeMap.set(store._id.toString(), {
                id: store._id.toString(),
                name: store.name,
                slug: store.slug,
                isActive: store.isActive,
            });
        }
    }

    return {
        managers: managers.map((m) => toManagerResponse(m, storeMap)),
        meta: {
            page: query.page,
            limit: query.limit,
            total: filteredTotal,
            totalPages: Math.max(1, Math.ceil(filteredTotal / query.limit)),
            counts: {
                total,
                pending: Math.max(0, total - active - deactivated),
                active,
                deactivated,
            },
        },
    };
};

const updateAdminManager = async (
    managerId: string,
    input: UpdateManagerInput,
): Promise<AdminManagerResponse> => {
    if (!ObjectId.isValid(managerId)) {
        throw new ManagerServiceError(400, "Invalid manager ID.");
    }

    const targetId = new ObjectId(managerId);
    const existingUser = await userCollection.findOne(
        { _id: targetId },
        { projection: MANAGER_PROJECTION },
    );

    if (!existingUser) {
        throw new ManagerServiceError(404, "Manager not found.");
    }

    if (existingUser.role !== "MANAGER") {
        throw new ManagerServiceError(
            400,
            "Target user is not a Store Manager.",
        );
    }

    const updateFields: Partial<UserRecord> & { updatedAt: Date } = {
        updatedAt: new Date(),
    };

    if (input.managerStatus !== undefined) {
        updateFields.managerStatus = input.managerStatus;
    }

    if (input.assignedStoreId !== undefined) {
        if (input.assignedStoreId === null || input.assignedStoreId === "") {
            updateFields.assignedStoreId = null;
        } else {
            if (!ObjectId.isValid(input.assignedStoreId)) {
                throw new ManagerServiceError(400, "Invalid store ID.");
            }
            const storeObjectId = new ObjectId(input.assignedStoreId);
            const store = await storeCollection.findOne(
                { _id: storeObjectId },
                { projection: { isActive: 1 } },
            );
            if (!store) {
                throw new ManagerServiceError(404, "Store not found.");
            }
            if (!store.isActive) {
                throw new ManagerServiceError(
                    400,
                    "Only active stores can be assigned to a manager.",
                );
            }
            updateFields.assignedStoreId = storeObjectId;
        }
    }

    const updatedUser = await userCollection.findOneAndUpdate(
        { _id: targetId, role: "MANAGER" },
        { $set: updateFields },
        { returnDocument: "after", projection: MANAGER_PROJECTION },
    );

    if (!updatedUser) {
        throw new ManagerServiceError(404, "Manager not found.");
    }

    const storeMap = new Map<string, AssignedStoreSummary>();
    if (
        updatedUser.assignedStoreId &&
        ObjectId.isValid(updatedUser.assignedStoreId.toString())
    ) {
        const store = await storeCollection.findOne(
            { _id: new ObjectId(updatedUser.assignedStoreId.toString()) },
            { projection: { name: 1, slug: 1, isActive: 1 } },
        );
        if (store) {
            storeMap.set(store._id.toString(), {
                id: store._id.toString(),
                name: store.name,
                slug: store.slug,
                isActive: store.isActive,
            });
        }
    }

    return toManagerResponse(updatedUser, storeMap);
};

export default {
    loadAdminManagers,
    updateAdminManager,
};
