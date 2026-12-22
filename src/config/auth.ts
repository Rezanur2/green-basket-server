import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { client, db } from "./db.ts";

const googleClientId = process.env.GOOGLE_CLIENT_ID;
const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET;
const betterAuthUrl = process.env.BETTER_AUTH_URL;

export const auth = betterAuth({
    baseURL: betterAuthUrl,
    emailAndPassword: {
        enabled: true,
        minPasswordLength: 6,
        autoSignIn: false,
    },
    socialProviders: googleClientId && googleClientSecret ? {
        google: {
            clientId: googleClientId,
            clientSecret: googleClientSecret,
        },
    } : {},
    database: mongodbAdapter(db, {
        client,
    }),
    user: {
        additionalFields: {
            role: {
                type: "string",
                required: false,
                defaultValue: "CUSTOMER",
                input: true,
            },
            managerStatus: {
                type: "string",
                required: false,
                defaultValue: null,
                input: false,
            },
            assignedStoreId: {
                type: "string",
                required: false,
                defaultValue: null,
                input: false,
            },
        },
    },
    hooks: {
        before: createAuthMiddleware(async (ctx) => {
            const body = ctx.body;
            if (!body || typeof body !== "object") {
                return;
            }

            if (ctx.path === "/sign-up/email" && "role" in body) {
                if (body.role !== "CUSTOMER" && body.role !== "MANAGER") {
                    throw new APIError("BAD_REQUEST", {
                        message: "Only CUSTOMER or MANAGER roles are allowed during registration.",
                    });
                }
            }

            if (ctx.path === "/update-user") {
                if (
                    "role" in body ||
                    "managerStatus" in body ||
                    "assignedStoreId" in body
                ) {
                    throw new APIError("FORBIDDEN", {
                        message:
                            "You cannot modify role, manager status, or assigned store.",
                    });
                }
            }
        }),
    },
    databaseHooks: {
        user: {
            create: {
                before: async (user, ctx) => {
                    const isEmailSignup = ctx?.path === "/sign-up/email";
                    const role =
                        isEmailSignup && user.role === "MANAGER" ? "MANAGER" : "CUSTOMER";

                    return {
                        data: {
                            ...user,
                            role,
                            managerStatus: role === "MANAGER" ? "PENDING" : null,
                        },
                    };
                },
            },
        },
    },
});
