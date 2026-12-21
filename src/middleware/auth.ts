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
