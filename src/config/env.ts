import "dotenv/config";

const mongoUri = process.env.MONGODB_URI;

if (!mongoUri) {
    throw new Error("MONGODB_URI is required");
}

const rawClientUrl =
    process.env.CLIENT_URL || process.env.BETTER_AUTH_URL || "http://localhost:3000";

function resolveClientOrigin(urlValue: string) {
    try {
        const parsed = new URL(urlValue);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            throw new Error("Unsupported protocol");
        }
        return parsed.origin;
    } catch {
        throw new Error("CLIENT_URL or BETTER_AUTH_URL must be a valid HTTP(S) URL");
    }
}

export const env = {
    mongodbUri: mongoUri,
    mongodbDbName: process.env.MONGODB_DB_NAME || "greenbasketDB",
    port: Number(process.env.PORT || 5000),
    stripeSecretKey: process.env.STRIPE_SECRET_KEY,
    stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
    clientUrl: resolveClientOrigin(rawClientUrl),
};