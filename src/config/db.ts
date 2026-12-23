import { MongoClient } from 'mongodb';
import { env } from './env.ts';

export const client = new MongoClient(env.mongodbUri);

export const db = client.db(env.mongodbDbName);

export async function connectToMongoDB() {
    try {
        await client.connect();
        await db.command({ ping: 1 });
        await db.collection("stores").createIndex({ slug: 1 }, { unique: true });
        await db.collection("categories").createIndex({ slug: 1 }, { unique: true });
        await db.collection("categories").createIndex(
            { name: 1 },
            { unique: true, collation: { locale: "en", strength: 2 } },
        );
        await db.collection("carts").createIndex({ customerId: 1 }, { unique: true });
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