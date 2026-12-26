import type { NextFunction, Request, Response } from "express";
import { fromNodeHeaders } from "better-auth/node";
import { ObjectId } from "mongodb";
import { auth } from "../config/auth.ts";
import { db } from "../config/db.ts";

export async function requireAuth(
    req: Request,
    res: Response,
    next: NextFunction,
) {
    try {
        const session = await auth.api.getSession({
            headers: fromNodeHeaders(req.headers),
        });

        if (!session?.user) {
            res.status(401).json({
                success: false,
                message: "Unauthorized",
            });
            return;
        }

        if (!ObjectId.isValid(session.user.id)) {
            res.status(401).json({
                success: false,
                message: "Unauthorized",
            });
            return;
        }

        const liveUser = await db.collection("user").findOne(
            { _id: new ObjectId(session.user.id) },
            { projection: { role: 1, managerStatus: 1, assignedStoreId: 1 } },
        );

        if (!liveUser) {
            res.status(401).json({
                success: false,
                message: "Unauthorized",
            });
            return;
        }

        res.locals.user = {
            ...session.user,
            role: liveUser.role ?? "CUSTOMER",
            managerStatus: liveUser.managerStatus ?? null,
            assignedStoreId: liveUser.assignedStoreId ?? null,
        };
        next();
    } catch (error) {
        next(error);
    }
}

export function requireRole(...allowedRoles: string[]) {
    return (req: Request, res: Response, next: NextFunction) => {
        const role = res.locals.user?.role as string | undefined;

        if (!role || !allowedRoles.includes(role)) {
            res.status(403).json({
                success: false,
                message: "Forbidden",
            });
            return;
        }

        next();
    };
}

async function verifyAssignedManager(
    req: Request,
    res: Response,
    next: NextFunction,
    options: { requireActiveStore: boolean },
) {
    try {
        const user = res.locals.user;
        if (!user || user.role !== "MANAGER") {
            res.status(403).json({
                success: false,
                message: "Forbidden",
            });
            return;
        }

        if (user.managerStatus === "DEACTIVATED") {
            res.status(403).json({
                success: false,
                message: "Your Store Manager account has been deactivated.",
            });
            return;
        }

        if (user.managerStatus !== "ACTIVE") {
            res.status(403).json({
                success: false,
                message:
                    "Your Store Manager account is awaiting administrator approval.",
            });
            return;
        }

        const assignedStoreId = user.assignedStoreId
            ? String(user.assignedStoreId)
            : "";

        if (!ObjectId.isValid(assignedStoreId)) {
            res.status(403).json({
                success: false,
                message: "No store is assigned to your account.",
            });
            return;
        }

        const store = await db.collection("stores").findOne(
            { _id: new ObjectId(assignedStoreId) },
            { projection: { isActive: 1 } },
        );

        if (!store) {
            res.status(403).json({
                success: false,
                message: "No store is assigned to your account.",
            });
            return;
        }

        if (options.requireActiveStore && !store.isActive) {
            res.status(403).json({
                success: false,
                message: "Your assigned store is currently inactive.",
            });
            return;
        }

        res.locals.assignedStoreId = store._id;
        next();
    } catch (error) {
        next(error);
    }
}

export async function requireActiveManager(
    req: Request,
    res: Response,
    next: NextFunction,
) {
    return verifyAssignedManager(req, res, next, { requireActiveStore: true });
}

export async function requireAssignedManagerForOrders(
    req: Request,
    res: Response,
    next: NextFunction,
) {
    return verifyAssignedManager(req, res, next, { requireActiveStore: false });
}
