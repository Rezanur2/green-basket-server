import { MongoClient } from 'mongodb';
import { env } from './env.ts';

const MONGO_CLIENT_OPTIONS = {
    serverSelectionTimeoutMS: 5000,
    maxPoolSize: 10,
};

export const client = new MongoClient(env.mongodbUri, MONGO_CLIENT_OPTIONS);

export const db = client.db(env.mongodbDbName);

let connectPromise: Promise<MongoClient> | null = null;
let indexPromise: Promise<void> | null = null;
let indexesInitialized = false;

function isTopologyConnected(): boolean {
    const topology = (
        client as unknown as { topology?: { isConnected?: () => boolean } }
    ).topology;
    return Boolean(topology?.isConnected?.());
}

export async function ensureMongoConnected(): Promise<MongoClient> {
    if (isTopologyConnected()) {
        return client;
    }

    if (!connectPromise) {
        connectPromise = client.connect().finally(() => {
            connectPromise = null;
        });
    }

    return connectPromise;
}

async function ensureIndexes() {
    if (indexesInitialized) {
        return;
    }

    if (!indexPromise) {
        indexPromise = (async () => {
        await db.collection("stores").createIndex({ slug: 1 }, { unique: true });
        await db.collection("stores").createIndex({ isActive: 1 });
        await db.collection("categories").createIndex({ slug: 1 }, { unique: true });
        await db.collection("categories").createIndex(
            { name: 1 },
            { unique: true, collation: { locale: "en", strength: 2 } },
        );
        await db.collection("products").createIndex({
            isDeleted: 1,
            storeId: 1,
            categoryId: 1,
            effectivePriceMinor: 1,
        });
        await db.collection("products").createIndex({
            isDeleted: 1,
            createdAt: -1,
        });
        await db.collection("products").createIndex({
            isDeleted: 1,
            name: "text",
            description: "text",
        });
        await db.collection("products").createIndex({
            storeId: 1,
            isDeleted: 1,
            stock: 1,
        });
        await db.collection("carts").createIndex({ customerId: 1 }, { unique: true });
        await db.collection("orders").createIndex(
            { orderNumber: 1 },
            { unique: true },
        );

        await db.collection("orders").createIndex(
            { customerId: 1, idempotencyKey: 1, storeId: 1 },
            { unique: true },
        );

        await db.collection("orders").createIndex({ checkoutId: 1 });

        await db.collection("orders").createIndex({ stripeSessionId: 1 });

        await db.collection("orders").createIndex(
            { customerId: 1, createdAt: -1 },
        );

        await db.collection("orders").createIndex(
            { storeId: 1, orderStatus: 1, createdAt: -1 },
        );

        await db.collection("orders").createIndex(
            { stockState: 1, reservationExpiresAt: 1 },
        );

        await db.collection("payments").createIndex(
            { orderId: 1, type: 1 },
            { unique: true },
        );

        await db.collection("payments").createIndex({ checkoutId: 1 });

        await db.collection("payments").createIndex({ transactionId: 1 });

        await db.collection("payments").createIndex(
            { status: 1, recordedAt: -1 },
        );

        await db.collection("webhookEvents").createIndex(
            { eventId: 1 },
            { unique: true },
        );
        indexesInitialized = true;
        })().finally(() => {
            indexPromise = null;
        });
    }

    return indexPromise;
}

export async function connectToMongoDB() {
    try {
        await ensureMongoConnected();
        await db.command({ ping: 1 });
        await ensureIndexes();
        console.log("You successfully connected to MongoDB!");
        return client;
    } catch {
        throw new Error("Failed to connect to MongoDB");
    }
}


// Call this only when your application terminates
export async function disconnectFromMongoDB() {
    await client.close();
}