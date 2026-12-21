import { MongoClient } from 'mongodb';
import { env } from './env.ts';

export const client = new MongoClient(env.mongodbUri);

export const db = client.db(env.mongodbDbName);

export async function connectToMongoDB() {
    try {
        await client.connect();
        await db.command({ ping: 1 });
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