import assert from "node:assert/strict";
import http from "node:http";
import { after, afterEach, describe, it, mock } from "node:test";
import { MongoTopologyClosedError } from "mongodb";

process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/greenbasket_test";
process.env.MONGODB_DB_NAME = "greenbasket_test";
process.env.BETTER_AUTH_SECRET =
    process.env.BETTER_AUTH_SECRET || "test-secret-key-for-unit-tests-only";

const { default: app } = await import("../app.ts");
const { client, db, disconnectFromMongoDB, ensureMongoConnected } = await import(
    "./db.ts"
);
const { default: globalErrorHandler } = await import(
    "../middleware/globalErrorHandler.ts"
);

describe("MongoDB Serverless Lifecycle & Global Error Handler", () => {
    after(async () => {
        await disconnectFromMongoDB();
    });

    afterEach(() => {
        mock.restoreAll();
    });

    it("deduplicates concurrent ensureMongoConnected calls into a single client.connect", async () => {
        let connectCalls = 0;
        let resolveConnect!: () => void;
        const gate = new Promise<void>((resolve) => {
            resolveConnect = resolve;
        });

        mock.method(client, "connect", async () => {
            connectCalls += 1;
            await gate;
            return client;
        });

        const pending = Promise.all([
            ensureMongoConnected(),
            ensureMongoConnected(),
            ensureMongoConnected(),
            ensureMongoConnected(),
        ]);

        resolveConnect();
        const results = await pending;

        assert.equal(connectCalls, 1);
        assert.equal(results.length, 4);
    });

    it("resets failed connectPromise and recovers on subsequent ensureMongoConnected call", async () => {
        let attempts = 0;
        mock.method(client, "connect", async () => {
            attempts += 1;
            if (attempts === 1) {
                throw new MongoTopologyClosedError();
            }
            return client;
        });

        await assert.rejects(
            () => ensureMongoConnected(),
            (err: unknown) => err instanceof MongoTopologyClosedError,
        );

        const recovered = await ensureMongoConnected();
        assert.equal(recovered, client);
        assert.equal(attempts, 2);
    });

    it("reconnects when topology reports isConnected() === false and skips when connected", async () => {
        let attempts = 0;
        let connected = false;

        const originalTopology = (
            client as unknown as { topology?: unknown }
        ).topology;
        Object.defineProperty(client, "topology", {
            configurable: true,
            get: () => ({
                isConnected: () => connected,
            }),
        });

        try {
            mock.method(client, "connect", async () => {
                attempts += 1;
                connected = true;
                return client;
            });

            await ensureMongoConnected();
            await ensureMongoConnected();
            assert.equal(attempts, 1);

            // Simulate closed/disconnected topology later
            connected = false;
            await ensureMongoConnected();
            assert.equal(attempts, 2);
        } finally {
            Object.defineProperty(client, "topology", {
                configurable: true,
                writable: true,
                value: originalTopology,
            });
        }
    });

    it("maps MongoDB connectivity errors to 503 DB_UNAVAILABLE without exposing raw driver messages", async () => {
        mock.method(client, "connect", async () => {
            throw new MongoTopologyClosedError();
        });

        const server = http.createServer(app);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const port = (server.address() as { port: number }).port;

        try {
            const res = await fetch(`http://127.0.0.1:${port}/api/v1/products`, {
                headers: { connection: "close" },
            });
            const body = (await res.json()) as Record<string, unknown>;
            assert.equal(res.status, 503);
            assert.deepEqual(body, {
                success: false,
                message: "Database temporarily unavailable. Please try again.",
                code: "DB_UNAVAILABLE",
            });
            assert.equal(JSON.stringify(body).includes("Topology is closed"), false);

            // Also verify /api/health returns 503 DB_UNAVAILABLE safely
            mock.restoreAll();
            mock.method(client, "connect", async () => client);
            mock.method(db, "command", async () => {
                throw Object.assign(new Error("ReplicaSetNoPrimary"), {
                    name: "MongoServerSelectionError",
                });
            });
            const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`, {
                headers: { connection: "close" },
            });
            const healthBody = (await healthRes.json()) as Record<string, unknown>;
            assert.equal(healthRes.status, 503);
            assert.equal(healthBody.code, "DB_UNAVAILABLE");
            assert.equal(JSON.stringify(healthBody).includes("ReplicaSetNoPrimary"), false);
        } finally {
            server.closeAllConnections();
            await new Promise<void>((resolve, reject) =>
                server.close((err) => (err ? reject(err) : resolve())),
            );
        }
    });

    it("hides unexpected 500 messages, preserves intentional errors, and delegates when headersSent", () => {
        const makeRes = (headersSent = false) => ({
            headersSent,
            statusCode: 200,
            body: null as unknown,
            status(code: number) {
                this.statusCode = code;
                return this;
            },
            json(payload: unknown) {
                this.body = payload;
                return this;
            },
        });

        // 1. Unexpected internal error -> safe 500
        const resUnexpected = makeRes();
        globalErrorHandler(
            new Error("mongodb+srv://internal-secret-host"),
            {} as never,
            resUnexpected as never,
            (() => {}) as never,
        );
        assert.equal(resUnexpected.statusCode, 500);
        assert.deepEqual(resUnexpected.body, {
            success: false,
            message: "Internal Server Error",
        });

        // 2. Intentional service error -> preserved fields
        const resIntentional = makeRes();
        globalErrorHandler(
            {
                statusCode: 409,
                message: "Your cart total has changed.",
                code: "TOTAL_CHANGED",
                summary: { totalMinor: 20000 },
            },
            {} as never,
            resIntentional as never,
            (() => {}) as never,
        );
        assert.equal(resIntentional.statusCode, 409);
        assert.deepEqual(resIntentional.body, {
            success: false,
            message: "Your cart total has changed.",
            code: "TOTAL_CHANGED",
            summary: { totalMinor: 20000 },
        });

        // 3. headersSent -> delegates to next(err)
        const resSent = makeRes(true);
        let delegatedErr: unknown;
        const sentErr = new Error("Already sent");
        globalErrorHandler(
            sentErr,
            {} as never,
            resSent as never,
            ((err?: unknown) => {
                delegatedErr = err;
            }) as never,
        );
        assert.equal(delegatedErr, sentErr);
        assert.equal(resSent.body, null);
    });
});
