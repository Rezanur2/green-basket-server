import { MongoClient } from 'mongodb';
import { env } from './env.ts';

export const client = new MongoClient(env.mongodbUri);

export const db = client.db(env.mongodbDbName);

export async function connectToMongoDB() {
    try {
        await client.connect();
        await db.command({ ping: 1 });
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
        console.log("You successfully connected to MongoDB!");
        return client;
    } catch (err) {
        throw new Error("Failed to connect to MongoDB");
    }
}


// Call this only when your application terminates
export async function disconnectFromMongoDB() {
    await client.close();
}