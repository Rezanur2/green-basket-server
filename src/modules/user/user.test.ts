import assert from "node:assert/strict";
import http from "node:http";
import { after, afterEach, beforeEach, describe, it, mock } from "node:test";
import { ObjectId } from "mongodb";

process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/greenbasket_test";
process.env.MONGODB_DB_NAME = "greenbasket_test";
process.env.BETTER_AUTH_SECRET =
    process.env.BETTER_AUTH_SECRET || "test-secret-key-for-unit-tests-only";

const { default: app } = await import("../../app.ts");
const { auth } = await import("../../config/auth.ts");
const { client, db, disconnectFromMongoDB } = await import("../../config/db.ts");
const { storeCollection } = await import("../store/store.model.ts");
const { userCollection } = await import("./user.model.ts");
type UserRecord = import("./user.model.ts").UserRecord;

async function sendJson(
    path: string,
    method: "GET" | "PATCH",
    body?: unknown,
    cookie = "session=valid",
) {
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
            method,
            headers: {
                ...(cookie ? { cookie } : {}),
                ...(body !== undefined ? { "content-type": "application/json" } : {}),
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        const json = (await response.json()) as Record<string, unknown>;
        return { status: response.status, body: json };
    } finally {
        await new Promise<void>((resolve, reject) =>
            server.close((err) => (err ? reject(err) : resolve())),
        );
    }
}

describe("S17.1 Profile Read and Update API", () => {
    after(async () => {
        await disconnectFromMongoDB();
    });

    afterEach(() => {
        mock.restoreAll();
    });

    beforeEach(() => {
        mock.method(client, "connect", async () => client);
    });

    it("returns 401 for unauthenticated GET and PATCH /api/v1/users/me", async () => {
        mock.method(auth.api, "getSession", async () => null);
        assert.equal((await sendJson("/api/v1/users/me", "GET", undefined, "")).status, 401);
        assert.equal((await sendJson("/api/v1/users/me", "PATCH", { name: "Test" }, "")).status, 401);
    });

    it("reads legacy profiles, updates allowed fields for all roles, persists on GET, and preserves assignedStore", async () => {
        const storeId = new ObjectId();

        for (const roleCase of [
            { role: "CUSTOMER" as const, managerStatus: null, assignedStoreId: null },
            { role: "MANAGER" as const, managerStatus: "ACTIVE" as const, assignedStoreId: storeId },
            { role: "ADMIN" as const, managerStatus: null, assignedStoreId: null },
        ]) {
            mock.restoreAll();
            mock.method(client, "connect", async () => client);
            const userId = new ObjectId();
            let storedUser: UserRecord = {
                _id: userId,
                name: "Initial Name",
                email: "user@example.com",
                image: null,
                // Deliberately omit phone and address to test legacy default ""
                role: roleCase.role,
                managerStatus: roleCase.managerStatus,
                assignedStoreId: roleCase.assignedStoreId,
            };

            mock.method(auth.api, "getSession", async () => ({
                user: { id: userId.toString() },
            }));
            mock.method(db, "collection", () => ({
                async findOne() {
                    return {
                        _id: storedUser._id,
                        role: storedUser.role,
                        managerStatus: storedUser.managerStatus,
                        assignedStoreId: storedUser.assignedStoreId,
                    };
                },
            }));
            mock.method(userCollection, "findOne", async () => storedUser);
            mock.method(userCollection, "findOneAndUpdate", async (_filter: unknown, update: { $set: Partial<UserRecord> }) => {
                storedUser = { ...storedUser, ...update.$set };
                return storedUser;
            });
            mock.method(storeCollection, "findOne", async () =>
                roleCase.assignedStoreId
                    ? { _id: storeId, name: "Fresh Mart", slug: "fresh-mart", isActive: true }
                    : null,
            );

            // Legacy GET defaults phone & address to ""
            const initialGet = await sendJson("/api/v1/users/me", "GET");
            assert.equal(initialGet.status, 200);
            const initialData = initialGet.body.data as Record<string, unknown>;
            assert.equal(initialData.phone, "");
            assert.equal(initialData.address, "");
            assert.equal(initialData.password, undefined);

            // PATCH updates allowed fields
            const patchRes = await sendJson("/api/v1/users/me", "PATCH", {
                name: "  Updated Name  ",
                image: "https://example.com/avatar.png",
                phone: "01711112222",
                address: "42 Green Road, Dhaka",
            });
            assert.equal(patchRes.status, 200);
            const patched = patchRes.body.data as Record<string, unknown>;
            assert.equal(patched.name, "Updated Name");
            assert.equal(patched.image, "https://example.com/avatar.png");
            assert.equal(patched.phone, "01711112222");
            assert.equal(patched.address, "42 Green Road, Dhaka");

            if (roleCase.role === "MANAGER") {
                assert.deepEqual(patched.assignedStore, {
                    id: storeId.toString(),
                    name: "Fresh Mart",
                    slug: "fresh-mart",
                    isActive: true,
                });
            }

            // Subsequent GET reflects persisted changes
            const afterGet = await sendJson("/api/v1/users/me", "GET");
            assert.equal(afterGet.status, 200);
            assert.deepEqual(afterGet.body.data, patched);

            // Clearing optional fields works cleanly
            const clearRes = await sendJson("/api/v1/users/me", "PATCH", {
                image: "",
                phone: "",
                address: null,
            });
            assert.equal(clearRes.status, 200);
            const cleared = clearRes.body.data as Record<string, unknown>;
            assert.equal(cleared.image, "");
            assert.equal(cleared.phone, "");
            assert.equal(cleared.address, "");
        }
    });

    it("rejects privilege escalation (403) and invalid/unsupported inputs (400) without mutating stored data", async () => {
        const userId = new ObjectId();
        const storedUser: UserRecord = {
            _id: userId,
            name: "Customer One",
            email: "customer@example.com",
            image: "https://example.com/pic.jpg",
            phone: "01700000000",
            address: "Dhaka",
            role: "CUSTOMER",
            managerStatus: null,
            assignedStoreId: null,
        };
        let updateCalls = 0;

        mock.method(auth.api, "getSession", async () => ({
            user: { id: userId.toString() },
        }));
        mock.method(db, "collection", () => ({
            async findOne() {
                return { _id: userId, role: "CUSTOMER", managerStatus: null, assignedStoreId: null };
            },
        }));
        mock.method(userCollection, "findOne", async () => storedUser);
        mock.method(userCollection, "findOneAndUpdate", async () => {
            updateCalls += 1;
            return storedUser;
        });

        // Privilege escalation attempts -> 403
        for (const payload of [
            { role: "ADMIN" },
            { name: "Valid", managerStatus: "ACTIVE" },
            { assignedStoreId: new ObjectId().toString() },
        ]) {
            const res = await sendJson("/api/v1/users/me", "PATCH", payload);
            assert.equal(res.status, 403);
        }

        // Unsupported or invalid fields -> 400
        for (const payload of [
            {},
            ["not", "an", "object"],
            { email: "hacked@example.com" },
            { password: "NewPassword1" },
            { id: new ObjectId().toString() },
            { name: "   " },
            { image: "javascript:alert(1)" },
            { phone: 12345 },
        ]) {
            const res = await sendJson("/api/v1/users/me", "PATCH", payload);
            assert.equal(res.status, 400);
        }

        assert.equal(updateCalls, 0);
    });
});
