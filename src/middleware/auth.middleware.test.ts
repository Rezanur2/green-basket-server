import assert from "node:assert/strict";
import http from "node:http";
import { after, afterEach, beforeEach, describe, it, mock } from "node:test";
import { ObjectId } from "mongodb";

process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/greenbasket_test";
process.env.MONGODB_DB_NAME = "greenbasket_test";
process.env.BETTER_AUTH_SECRET =
    process.env.BETTER_AUTH_SECRET || "test-secret-key-for-unit-tests-only";

const { default: app } = await import("../app.ts");
const { auth } = await import("../config/auth.ts");
const { client, db, disconnectFromMongoDB } = await import("../config/db.ts");
const {
    requireActiveManager,
    requireAssignedManagerForOrders,
    requireAuth,
    requireRole,
} = await import("./auth.ts");

function createMockRes() {
    return {
        statusCode: 200,
        body: null as unknown,
        locals: {} as Record<string, unknown>,
        status(code: number) {
            this.statusCode = code;
            return this;
        },
        json(payload: unknown) {
            this.body = payload;
            return this;
        },
    };
}

describe("S04-S07 Auth Middleware & Better Auth Role Guards", () => {
    after(async () => {
        await disconnectFromMongoDB();
    });

    afterEach(() => {
        mock.restoreAll();
    });

    beforeEach(() => {
        mock.method(client, "connect", async () => client);
    });

    it("enforces requireAuth (401) for missing session, invalid ObjectId, and missing DB user", async () => {
        mock.method(auth.api, "getSession", async () => null);
        const resNoSession = createMockRes();
        let nextCalled = false;
        await requireAuth({ headers: {} } as never, resNoSession as never, () => {
            nextCalled = true;
        });
        assert.equal(nextCalled, false);
        assert.equal(resNoSession.statusCode, 401);

        mock.restoreAll();
        mock.method(auth.api, "getSession", async () => ({
            user: { id: "not-an-object-id" },
        }));
        const resBadId = createMockRes();
        await requireAuth({ headers: {} } as never, resBadId as never, () => {
            nextCalled = true;
        });
        assert.equal(nextCalled, false);
        assert.equal(resBadId.statusCode, 401);

        mock.restoreAll();
        const missingId = new ObjectId().toString();
        mock.method(auth.api, "getSession", async () => ({
            user: { id: missingId },
        }));
        mock.method(db, "collection", () => ({
            async findOne() {
                return null;
            },
        }));
        const resMissingUser = createMockRes();
        await requireAuth({ headers: {} } as never, resMissingUser as never, () => {
            nextCalled = true;
        });
        assert.equal(nextCalled, false);
        assert.equal(resMissingUser.statusCode, 401);
    });

    it("enforces requireRole (403) and live DB manager status/store isolation", async () => {
        const resWrongRole = createMockRes();
        resWrongRole.locals.user = { role: "CUSTOMER" };
        let nextCalled = false;
        requireRole("ADMIN")(
            {} as never,
            resWrongRole as never,
            () => {
                nextCalled = true;
            },
        );
        assert.equal(nextCalled, false);
        assert.equal(resWrongRole.statusCode, 403);

        // PENDING manager -> 403
        const resPending = createMockRes();
        resPending.locals.user = { role: "MANAGER", managerStatus: "PENDING", assignedStoreId: null };
        await requireActiveManager({} as never, resPending as never, () => {
            nextCalled = true;
        });
        assert.equal(resPending.statusCode, 403);

        // DEACTIVATED manager -> 403 (mid-session deactivation)
        const storeId = new ObjectId();
        const resDeactivated = createMockRes();
        resDeactivated.locals.user = {
            role: "MANAGER",
            managerStatus: "DEACTIVATED",
            assignedStoreId: storeId,
        };
        await requireActiveManager({} as never, resDeactivated as never, () => {
            nextCalled = true;
        });
        assert.equal(resDeactivated.statusCode, 403);

        // ACTIVE unassigned manager -> 403
        const resUnassigned = createMockRes();
        resUnassigned.locals.user = {
            role: "MANAGER",
            managerStatus: "ACTIVE",
            assignedStoreId: null,
        };
        await requireActiveManager({} as never, resUnassigned as never, () => {
            nextCalled = true;
        });
        assert.equal(resUnassigned.statusCode, 403);

        // ACTIVE manager with inactive store: product write blocked (403), order fulfillment allowed
        mock.method(db, "collection", () => ({
            async findOne() {
                return { _id: storeId, isActive: false };
            },
        }));
        const resInactiveStoreProduct = createMockRes();
        resInactiveStoreProduct.locals.user = {
            role: "MANAGER",
            managerStatus: "ACTIVE",
            assignedStoreId: storeId,
        };
        await requireActiveManager({} as never, resInactiveStoreProduct as never, () => {
            nextCalled = true;
        });
        assert.equal(nextCalled, false);
        assert.equal(resInactiveStoreProduct.statusCode, 403);

        const resInactiveStoreOrder = createMockRes();
        resInactiveStoreOrder.locals.user = {
            role: "MANAGER",
            managerStatus: "ACTIVE",
            assignedStoreId: storeId,
        };
        await requireAssignedManagerForOrders(
            {} as never,
            resInactiveStoreOrder as never,
            () => {
                nextCalled = true;
            },
        );
        assert.equal(nextCalled, true);
        assert.equal(
            (resInactiveStoreOrder.locals.assignedStoreId as ObjectId).toString(),
            storeId.toString(),
        );
    });

    it("blocks privileged field overrides on /api/auth/update-user (403)", async () => {
        const server = http.createServer(app);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const port = (server.address() as { port: number }).port;

        try {
            for (const payload of [
                { role: "ADMIN" },
                { managerStatus: "ACTIVE" },
                { assignedStoreId: new ObjectId().toString() },
            ]) {
                const res = await fetch(`http://127.0.0.1:${port}/api/auth/update-user`, {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        connection: "close",
                    },
                    body: JSON.stringify(payload),
                });
                await res.body?.cancel();
                assert.equal(res.status, 403);
            }
        } finally {
            server.closeAllConnections();
            await new Promise<void>((resolve, reject) =>
                server.close((err) => (err ? reject(err) : resolve())),
            );
        }
    });

    it("assigns PENDING for email MANAGER signup and forces CUSTOMER for Google OAuth signup", async () => {
        const hook = auth.options.databaseHooks?.user?.create?.before;
        assert.ok(hook);

        const managerResult = await hook(
            { role: "MANAGER", email: "mgr@example.com", name: "Mgr" } as never,
            { path: "/sign-up/email" } as never,
        );
        assert.deepEqual(
            {
                role: (managerResult as { data: Record<string, unknown> }).data.role,
                managerStatus: (managerResult as { data: Record<string, unknown> }).data
                    .managerStatus,
            },
            { role: "MANAGER", managerStatus: "PENDING" },
        );

        const googleResult = await hook(
            { role: "ADMIN", email: "oauth@example.com", name: "OAuth" } as never,
            { path: "/callback/google" } as never,
        );
        assert.deepEqual(
            {
                role: (googleResult as { data: Record<string, unknown> }).data.role,
                managerStatus: (googleResult as { data: Record<string, unknown> }).data
                    .managerStatus,
            },
            { role: "CUSTOMER", managerStatus: null },
        );
    });
});
