import { MongoServerError, ObjectId, type Filter } from "mongodb";
import {
    storeCollection,
    type CreateStoreInput,
    type StoreListMeta,
    type StoreRecord,
    type StoreResponse,
    type UpdateStoreInput,
} from "./store.model.ts";

export class StoreServiceError extends Error {
    statusCode: number;

    constructor(statusCode: number, message: string) {
        super(message);
        this.statusCode = statusCode;
    }
}

export function toStoreSlug(name: string) {
    return name
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
}

function toStoreResponse(store: StoreRecord): StoreResponse {
    return {
        id: store._id.toString(),
        name: store.name,
        slug: store.slug,
        logoUrl: store.logoUrl,
        description: store.description,
        address: store.address,
        phone: store.phone,
        isActive: store.isActive,
        createdBy: store.createdBy.toString(),
        createdAt: store.createdAt.toISOString(),
        updatedAt: store.updatedAt.toISOString(),
    };
}

async function generateUniqueSlug(name: string): Promise<string> {
    const baseSlug = toStoreSlug(name);
    if (!baseSlug) {
        throw new StoreServiceError(
            400,
            "Store name must include letters or numbers.",
        );
    }

    let candidate = baseSlug;
    let suffix = 2;

    while (
        await storeCollection.findOne(
            { slug: candidate },
            { projection: { _id: 1 } },
        )
    ) {
        candidate = `${baseSlug}-${suffix}`;
        suffix += 1;
    }

    return candidate;
}

const createStore = async (
    input: CreateStoreInput,
    actingAdminId: string,
): Promise<StoreResponse> => {
    if (!ObjectId.isValid(actingAdminId)) {
        throw new StoreServiceError(401, "Unauthorized");
    }

    const adminObjectId = new ObjectId(actingAdminId);
    const maxAttempts = 5;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const slug = await generateUniqueSlug(input.name);
        const now = new Date();
        const newStore = {
            name: input.name,
            slug,
            logoUrl: input.logoUrl,
            description: input.description,
            address: input.address,
            phone: input.phone,
            isActive: true,
            createdBy: adminObjectId,
            createdAt: now,
            updatedAt: now,
        };

        try {
            const result = await storeCollection.insertOne(newStore);
            return toStoreResponse({
                _id: result.insertedId,
                ...newStore,
            });
        } catch (error) {
            if (error instanceof MongoServerError && error.code === 11000) {
                continue;
            }
            throw error;
        }
    }

    throw new StoreServiceError(
        409,
        "Could not generate a unique store slug. Please try again.",
    );
};

function escapeRegex(value: string) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface LoadStoresQuery {
    search?: string;
    isActive?: boolean;
    page: number;
    limit: number;
}

const loadAdminStores = async (
    query: LoadStoresQuery,
): Promise<{ stores: StoreResponse[]; meta: StoreListMeta }> => {
    const filter: Filter<Omit<StoreRecord, "_id">> = {};

    if (typeof query.isActive === "boolean") {
        filter.isActive = query.isActive;
    }

    const search = query.search?.trim();
    if (search) {
        const pattern = new RegExp(escapeRegex(search), "i");
        filter.$or = [{ name: pattern }, { slug: pattern }, { address: pattern }];
    }

    const skip = (query.page - 1) * query.limit;

    const [stores, filteredTotal, totalStores, activeStores] =
        await Promise.all([
            storeCollection
                .find(filter)
                .sort({ createdAt: -1, _id: -1 })
                .skip(skip)
                .limit(query.limit)
                .toArray(),
            storeCollection.countDocuments(filter),
            storeCollection.countDocuments({}),
            storeCollection.countDocuments({ isActive: true }),
        ]);

    const inactiveStores = totalStores - activeStores;

    return {
        stores: stores.map(toStoreResponse),
        meta: {
            page: query.page,
            limit: query.limit,
            total: filteredTotal,
            totalPages: Math.max(1, Math.ceil(filteredTotal / query.limit)),
            counts: {
                total: totalStores,
                active: activeStores,
                inactive: inactiveStores,
            },
        },
    };
};

const updateStore = async (
    storeId: string,
    input: UpdateStoreInput,
): Promise<StoreResponse> => {
    if (!ObjectId.isValid(storeId)) {
        throw new StoreServiceError(400, "Invalid store ID.");
    }

    const updateFields: Partial<Omit<StoreRecord, "_id">> = {
        updatedAt: new Date(),
    };

    if (input.name !== undefined) updateFields.name = input.name;
    if (input.logoUrl !== undefined) updateFields.logoUrl = input.logoUrl;
    if (input.description !== undefined) {
        updateFields.description = input.description;
    }
    if (input.address !== undefined) updateFields.address = input.address;
    if (input.phone !== undefined) updateFields.phone = input.phone;
    if (input.isActive !== undefined) updateFields.isActive = input.isActive;

    const updatedStore = await storeCollection.findOneAndUpdate(
        { _id: new ObjectId(storeId) },
        { $set: updateFields },
        { returnDocument: "after" },
    );

    if (!updatedStore) {
        throw new StoreServiceError(404, "Store not found.");
    }

    return toStoreResponse(updatedStore);
};

const getPublicStores = async () => {
    const stores = await storeCollection
        .find({ isActive: true }, { projection: { name: 1 } })
        .sort({ name: 1, _id: 1 })
        .toArray();

    return stores.map((store) => ({ id: store._id.toString(), name: store.name }));
};

export default {
    getPublicStores,
    loadAdminStores,
    createStore,
    updateStore,
};
