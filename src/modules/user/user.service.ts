import { ObjectId, type Filter } from "mongodb";
import { storeCollection } from "../store/store.model.ts";
import {
    userCollection,
    type PublicUser,
    type UserListMeta,
    type UserRecord,
    type UserRole,
} from "./user.model.ts";

export class UserServiceError extends Error {
    statusCode: number;

    constructor(statusCode: number, message: string) {
        super(message);
        this.statusCode = statusCode;
    }
}

const USER_PROJECTION = {
    name: 1,
    email: 1,
    image: 1,
    phone: 1,
    address: 1,
    role: 1,
    managerStatus: 1,
    assignedStoreId: 1,
} as const;

const PRIVILEGED_PROFILE_FIELDS = new Set([
    "role",
    "managerStatus",
    "assignedStoreId",
]);

const ALLOWED_PROFILE_FIELDS = new Set([
    "name",
    "image",
    "phone",
    "address",
]);

function toPublicUser(user: UserRecord): PublicUser {
    return {
        id: user._id.toString(),
        name: user.name,
        email: user.email,
        image: user.image ?? null,
        phone: user.phone ?? "",
        address: user.address ?? "",
        role: user.role ?? "CUSTOMER",
        managerStatus: user.managerStatus ?? null,
        assignedStoreId: user.assignedStoreId
            ? user.assignedStoreId.toString()
            : null,
    };
}

function escapeRegex(value: string) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface LoadUsersQuery {
    search?: string;
    sort?: "asc" | "desc";
    role?: UserRole;
    page: number;
    limit: number;
}

const loadAllUsers = async (
    query: LoadUsersQuery,
): Promise<{ users: PublicUser[]; meta: UserListMeta }> => {
    const filter: Filter<UserRecord> = {};

    if (query.role === "CUSTOMER") {
        filter.$or = [
            { role: "CUSTOMER" },
            { role: { $exists: false } },
        ];
    } else if (query.role) {
        filter.role = query.role;
    }

    const search = query.search?.trim();
    if (search) {
        const pattern = new RegExp(escapeRegex(search), "i");
        const searchCondition: Filter<UserRecord> = {
            $or: [{ name: pattern }, { email: pattern }],
        };

        if (filter.$or) {
            filter.$and = [{ $or: filter.$or }, searchCondition];
            delete filter.$or;
        } else {
            filter.$or = searchCondition.$or;
        }
    }

    const direction = query.sort === "desc" ? -1 : 1;
    const skip = (query.page - 1) * query.limit;

    const [users, total, customers, managers, admins] = await Promise.all([
        userCollection
            .find(filter, { projection: USER_PROJECTION })
            .collation({ locale: "en", strength: 2 })
            .sort({ name: direction, email: direction, _id: direction })
            .skip(skip)
            .limit(query.limit)
            .toArray(),
        userCollection.countDocuments(filter),
        userCollection.countDocuments({
            $or: [{ role: "CUSTOMER" }, { role: { $exists: false } }],
        }),
        userCollection.countDocuments({ role: "MANAGER" }),
        userCollection.countDocuments({ role: "ADMIN" }),
    ]);

    return {
        users: users.map(toPublicUser),
        meta: {
            page: query.page,
            limit: query.limit,
            total,
            totalPages: Math.max(1, Math.ceil(total / query.limit)),
            counts: {
                customers,
                managers,
                admins,
            },
        },
    };
};

const updateUserRole = async (
    targetUserId: string,
    nextRole: "CUSTOMER" | "MANAGER",
    actingAdminId: string,
): Promise<PublicUser> => {
    if (!ObjectId.isValid(targetUserId)) {
        throw new UserServiceError(400, "Invalid user ID.");
    }

    if (targetUserId === actingAdminId) {
        throw new UserServiceError(403, "You cannot change your own role.");
    }

    const targetObjectId = new ObjectId(targetUserId);
    const existingUser = await userCollection.findOne(
        { _id: targetObjectId },
        { projection: USER_PROJECTION },
    );

    if (!existingUser) {
        throw new UserServiceError(404, "User not found.");
    }

    const currentRole = existingUser.role ?? "CUSTOMER";

    if (currentRole === "ADMIN") {
        throw new UserServiceError(
            403,
            "Existing ADMIN accounts cannot be modified.",
        );
    }

    if (currentRole === nextRole) {
        return toPublicUser(existingUser);
    }

    if (
        currentRole === "MANAGER" &&
        nextRole === "CUSTOMER" &&
        existingUser.assignedStoreId
    ) {
        throw new UserServiceError(
            409,
            "Unassign this Store Manager from their store before changing role to CUSTOMER.",
        );
    }

    const updateFields =
        nextRole === "MANAGER"
            ? {
                  role: "MANAGER" as const,
                  managerStatus: "PENDING" as const,
                  assignedStoreId: null,
                  updatedAt: new Date(),
              }
            : {
                  role: "CUSTOMER" as const,
                  managerStatus: null,
                  assignedStoreId: null,
                  updatedAt: new Date(),
              };

    const updatedUser = await userCollection.findOneAndUpdate(
        { _id: targetObjectId },
        { $set: updateFields },
        { returnDocument: "after", projection: USER_PROJECTION },
    );

    if (!updatedUser) {
        throw new UserServiceError(404, "User not found.");
    }

    return toPublicUser(updatedUser);
};

const getMyProfile = async (userId: string) => {
    if (!ObjectId.isValid(userId)) {
        throw new UserServiceError(401, "Unauthorized");
    }

    const user = await userCollection.findOne(
        { _id: new ObjectId(userId) },
        { projection: USER_PROJECTION },
    );

    if (!user) {
        throw new UserServiceError(404, "User not found.");
    }

    const publicUser = toPublicUser(user);
    let assignedStore: {
        id: string;
        name: string;
        slug: string;
        isActive: boolean;
    } | null = null;

    if (
        publicUser.assignedStoreId &&
        ObjectId.isValid(publicUser.assignedStoreId)
    ) {
        const store = await storeCollection.findOne(
            { _id: new ObjectId(publicUser.assignedStoreId) },
            { projection: { name: 1, slug: 1, isActive: 1 } },
        );
        if (store) {
            assignedStore = {
                id: store._id.toString(),
                name: store.name,
                slug: store.slug,
                isActive: store.isActive,
            };
        }
    }

    return {
        ...publicUser,
        assignedStore,
    };
};

function isValidHttpUrl(value: string) {
    try {
        const parsed = new URL(value);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
        return false;
    }
}

const updateMyProfile = async (userId: string, payload: unknown) => {
    if (!ObjectId.isValid(userId)) {
        throw new UserServiceError(401, "Unauthorized");
    }

    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new UserServiceError(400, "Invalid profile payload.");
    }

    const input = payload as Record<string, unknown>;
    const keys = Object.keys(input);

    for (const key of keys) {
        if (PRIVILEGED_PROFILE_FIELDS.has(key)) {
            throw new UserServiceError(
                403,
                "You cannot modify role, manager status, or assigned store.",
            );
        }
        if (!ALLOWED_PROFILE_FIELDS.has(key)) {
            throw new UserServiceError(
                400,
                `Unsupported profile field: ${key}.`,
            );
        }
    }

    const updateFields: Partial<
        Pick<UserRecord, "name" | "image" | "phone" | "address">
    > = {};

    if ("name" in input) {
        if (typeof input.name !== "string") {
            throw new UserServiceError(400, "Name must be a string.");
        }
        const trimmedName = input.name.trim();
        if (trimmedName.length < 1 || trimmedName.length > 100) {
            throw new UserServiceError(
                400,
                "Name must be between 1 and 100 characters.",
            );
        }
        updateFields.name = trimmedName;
    }

    if ("image" in input) {
        if (input.image === null) {
            updateFields.image = "";
        } else if (typeof input.image === "string") {
            const trimmedImage = input.image.trim();
            if (trimmedImage === "") {
                updateFields.image = "";
            } else {
                if (trimmedImage.length > 500 || !isValidHttpUrl(trimmedImage)) {
                    throw new UserServiceError(
                        400,
                        "Image must be a valid HTTP or HTTPS URL.",
                    );
                }
                updateFields.image = trimmedImage;
            }
        } else {
            throw new UserServiceError(400, "Image must be a URL string or null.");
        }
    }

    if ("phone" in input) {
        if (input.phone === null) {
            updateFields.phone = "";
        } else if (typeof input.phone === "string") {
            const trimmedPhone = input.phone.trim();
            if (trimmedPhone.length > 30) {
                throw new UserServiceError(
                    400,
                    "Phone must be 30 characters or fewer.",
                );
            }
            updateFields.phone = trimmedPhone;
        } else {
            throw new UserServiceError(400, "Phone must be a string or null.");
        }
    }

    if ("address" in input) {
        if (input.address === null) {
            updateFields.address = "";
        } else if (typeof input.address === "string") {
            const trimmedAddress = input.address.trim();
            if (trimmedAddress.length > 300) {
                throw new UserServiceError(
                    400,
                    "Address must be 300 characters or fewer.",
                );
            }
            updateFields.address = trimmedAddress;
        } else {
            throw new UserServiceError(400, "Address must be a string or null.");
        }
    }

    if (Object.keys(updateFields).length === 0) {
        throw new UserServiceError(
            400,
            "At least one profile field is required.",
        );
    }

    const updatedUser = await userCollection.findOneAndUpdate(
        { _id: new ObjectId(userId) },
        {
            $set: {
                ...updateFields,
                updatedAt: new Date(),
            },
        },
        { returnDocument: "after", projection: USER_PROJECTION },
    );

    if (!updatedUser) {
        throw new UserServiceError(404, "User not found.");
    }

    return getMyProfile(userId);
};

export default {
    loadAllUsers,
    updateUserRole,
    getMyProfile,
    updateMyProfile,
};
