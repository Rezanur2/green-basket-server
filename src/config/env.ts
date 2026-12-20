import "dotenv/config";

const mongoUri = process.env.MONGODB_URI;

if (!mongoUri) {
    throw new Error("MONGODB_URI is required");
}

export const env = {
    mongodbUri: mongoUri,
    mongodbDbName: process.env.MONGODB_DB_NAME || "greenbasketDB",
    port: Number(process.env.PORT || 5000),
};