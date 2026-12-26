import assert from "node:assert/strict";
import http from "node:http";
import { after, afterEach, beforeEach, describe, it, mock } from "node:test";

process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/greenbasket_test";
process.env.MONGODB_DB_NAME = "greenbasket_test";
process.env.BETTER_AUTH_SECRET =
    process.env.BETTER_AUTH_SECRET || "test-secret-key-for-unit-tests-only";

const { default: app } = await import("./app.ts");
const { auth } = await import("./config/auth.ts");
const { client, db, disconnectFromMongoDB } = await import("./config/db.ts");
const { env } = await import("./config/env.ts");

async function requestApp(
    path: string,
    options: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
            method: options.method ?? "GET",
            headers: {
                connection: "close",
                ...(options.body !== undefined
                    ? { "content-type": "application/json" }
                    : {}),
                ...(options.headers ?? {}),
            },
            ...(options.body !== undefined
                ? { body: JSON.stringify(options.body) }
                : {}),
        });
        const json = (await response.json()) as Record<string, unknown>;
        return { status: response.status, body: json };
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
            server.close((err) => (err ? reject(err) : resolve())),
        );
    }
}

describe("S21.1 Foundation & Authentication Regressions", () => {
    after(async () => {
        await disconnectFromMongoDB();
    });

    afterEach(() => {
        mock.restoreAll();
    });

    beforeEach(() => {
        mock.method(client, "connect", async () => client);
    });

    it("returns 200 on /api/health when MongoDB ping succeeds", async () => {
        mock.method(db, "command", async () => ({ ok: 1 }));

        const res = await requestApp("/api/health");
        assert.equal(res.status, 200);
        assert.deepEqual(res.body, {
            success: true,
            data: { status: "ok", db: "connected" },
        });
    });

    it("returns 503 with safe error payload on /api/health when MongoDB ping fails", async () => {
        mock.method(db, "command", async () => {
            throw new Error("mongodb+srv://secret-user:secret-pass@cluster.example.net");
        });

        const res = await requestApp("/api/health");
        assert.equal(res.status, 503);
        assert.deepEqual(res.body, {
            success: false,
            message: "Database readiness check failed.",
            code: "DB_UNAVAILABLE",
            data: { status: "error", db: "disconnected" },
        });
        assert.equal(JSON.stringify(res.body).includes("secret-pass"), false);
    });

    it("returns JSON 404 for unknown routes", async () => {
        const getNotFound = await requestApp("/api/v1/nonexistent-endpoint");
        assert.equal(getNotFound.status, 404);
        assert.deepEqual(getNotFound.body, {
            success: false,
            message: "Route not found.",
            code: "NOT_FOUND",
        });

        const postNotFound = await requestApp("/unknown-route", {
            method: "POST",
            body: { test: true },
        });
        assert.equal(postNotFound.status, 404);
        assert.deepEqual(postNotFound.body, {
            success: false,
            message: "Route not found.",
            code: "NOT_FOUND",
        });
    });

    it("enforces Better Auth password complexity (min 6, 1 upper, 1 lower) and trustedOrigins", async () => {
        const trustedOrigins = auth.options.trustedOrigins;
        assert.ok(Array.isArray(trustedOrigins));
        assert.ok(trustedOrigins.includes(env.clientUrl));

        for (const weakPassword of ["Ab123", "abcdef1", "ABCDEF1", "123456"]) {
            const res = await requestApp("/api/auth/sign-up/email", {
                method: "POST",
                headers: { origin: env.clientUrl },
                body: {
                    name: "Test User",
                    email: "test@example.com",
                    password: weakPassword,
                    role: "CUSTOMER",
                },
            });
            assert.equal(res.status, 400);
            assert.equal(
                res.body.message,
                "Password must be at least 6 characters long and contain at least one uppercase and one lowercase letter.",
            );
        }

        const badRoleRes = await requestApp("/api/auth/sign-up/email", {
            method: "POST",
            headers: { origin: env.clientUrl },
            body: {
                name: "Test Admin",
                email: "admin@example.com",
                password: "ValidPassword1",
                role: "ADMIN",
            },
        });
        assert.equal(badRoleRes.status, 400);
        assert.equal(
            badRoleRes.body.message,
            "Only CUSTOMER or MANAGER roles are allowed during registration.",
        );
    });

    it("rejects untrusted origins on Better Auth endpoints", async () => {
        const res = await requestApp("/api/auth/sign-up/email", {
            method: "POST",
            headers: { origin: "https://evil.example.com" },
            body: {
                name: "Test User",
                email: "test@example.com",
                password: "ValidPassword1",
                role: "CUSTOMER",
            },
        });
        assert.equal(res.status, 403);
        assert.equal(res.body.code, "INVALID_ORIGIN");
    });
});
