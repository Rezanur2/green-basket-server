import { MongoServerError, ObjectId } from "mongodb";
import {
    storeCollection,
    type CreateStoreInput,
    type StoreRecord,
    type StoreResponse,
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

export default {
    createStore,
};
