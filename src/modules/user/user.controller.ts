import type { NextFunction, Request, Response } from "express";
import type { UserRole } from "./user.model.ts";
import userService, { UserServiceError } from "./user.service.ts";

const VALID_ROLES: UserRole[] = ["CUSTOMER", "MANAGER", "ADMIN"];

const getAllUsers = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const search =
            typeof req.query.search === "string" ? req.query.search : undefined;
        const rawRole =
            typeof req.query.role === "string"
                ? req.query.role.trim().toUpperCase()
                : "";

        let role: UserRole | undefined;
        if (rawRole && rawRole !== "ALL") {
            if (!VALID_ROLES.includes(rawRole as UserRole)) {
                res.status(400).json({
                    success: false,
                    message: "Invalid role filter.",
                });
                return;
            }
            role = rawRole as UserRole;
        }

        const rawPage = Number(req.query.page ?? 1);
        const rawLimit = Number(req.query.limit ?? 8);
        const page =
            Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
        const limit =
            Number.isInteger(rawLimit) && rawLimit >= 1
                ? Math.min(rawLimit, 100)
                : 8;

        const result = await userService.loadAllUsers({
            search,
            sort: req.query.sort === "desc" ? "desc" : "asc",
            role,
            page,
            limit,
        });

        res.status(200).json({
            success: true,
            data: result.users,
            meta: result.meta,
        });
    } catch (error) {
        next(error);
    }
};

const updateUserRole = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const targetId = Array.isArray(req.params.id)
            ? req.params.id[0]
            : req.params.id;
        const requestedRole = req.body?.role;

        if (!targetId) {
            res.status(400).json({
                success: false,
                message: "User ID is required.",
            });
            return;
        }

        if (requestedRole === "ADMIN") {
            res.status(403).json({
                success: false,
                message: "Promoting users to ADMIN is not allowed.",
            });
            return;
        }

        if (requestedRole !== "CUSTOMER" && requestedRole !== "MANAGER") {
            res.status(400).json({
                success: false,
                message: "Role must be CUSTOMER or MANAGER.",
            });
            return;
        }

        const actingAdminId = String(res.locals.user?.id ?? "");
        const updatedUser = await userService.updateUserRole(
            targetId,
            requestedRole,
            actingAdminId,
        );

        res.status(200).json({
            success: true,
            message: "User role updated successfully.",
            data: updatedUser,
        });
    } catch (error) {
        if (error instanceof UserServiceError) {
            res.status(error.statusCode).json({
                success: false,
                message: error.message,
            });
            return;
        }
        next(error);
    }
};

const getMe = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = String(res.locals.user?.id ?? "");
        const profile = await userService.getMyProfile(userId);

        res.status(200).json({
            success: true,
            data: profile,
        });
    } catch (error) {
        if (error instanceof UserServiceError) {
            res.status(error.statusCode).json({
                success: false,
                message: error.message,
            });
            return;
        }
        next(error);
    }
};

const updateMe = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = String(res.locals.user?.id ?? "");
        const profile = await userService.updateMyProfile(userId, req.body);

        res.status(200).json({
            success: true,
            message: "Profile updated successfully.",
            data: profile,
        });
    } catch (error) {
        if (error instanceof UserServiceError) {
            res.status(error.statusCode).json({
                success: false,
                message: error.message,
            });
            return;
        }
        next(error);
    }
};

export const UserController = {
    getAllUsers,
    updateUserRole,
    getMe,
    updateMe,
};
