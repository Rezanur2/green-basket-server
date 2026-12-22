import type { NextFunction, Request, Response } from "express";
import type { UpdateManagerInput, ValidManagerStatus } from "./manager.model.ts";
import managerService, { ManagerServiceError } from "./manager.service.ts";

const VALID_STATUSES: ValidManagerStatus[] = ["PENDING", "ACTIVE", "DEACTIVATED"];

const getAdminManagers = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const search =
            typeof req.query.search === "string" ? req.query.search : undefined;
        const rawStatus =
            typeof req.query.managerStatus === "string"
                ? req.query.managerStatus.trim().toUpperCase()
                : "";

        let managerStatus: ValidManagerStatus | undefined;
        if (rawStatus && rawStatus !== "ALL") {
            if (!VALID_STATUSES.includes(rawStatus as ValidManagerStatus)) {
                res.status(400).json({
                    success: false,
                    message: "Invalid managerStatus filter.",
                });
                return;
            }
            managerStatus = rawStatus as ValidManagerStatus;
        }

        const rawPage = Number(req.query.page ?? 1);
        const rawLimit = Number(req.query.limit ?? 8);
        const page =
            Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
        const limit =
            Number.isInteger(rawLimit) && rawLimit >= 1
                ? Math.min(rawLimit, 100)
                : 8;

        const result = await managerService.loadAdminManagers({
            search,
            managerStatus,
            page,
            limit,
        });

        res.status(200).json({
            success: true,
            data: result.managers,
            meta: result.meta,
        });
    } catch (error) {
        next(error);
    }
};

const updateAdminManager = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const managerId = Array.isArray(req.params.id)
            ? req.params.id[0]
            : req.params.id;
        if (!managerId) {
            res.status(400).json({
                success: false,
                message: "Manager ID is required.",
            });
            return;
        }

        const body = req.body;
        if (!body || typeof body !== "object" || Array.isArray(body)) {
            res.status(400).json({
                success: false,
                message: "Invalid request body.",
            });
            return;
        }

        const updates: UpdateManagerInput = {};

        if ("managerStatus" in body && body.managerStatus !== undefined) {
            if (
                typeof body.managerStatus !== "string" ||
                !VALID_STATUSES.includes(body.managerStatus as ValidManagerStatus)
            ) {
                res.status(400).json({
                    success: false,
                    message:
                        "managerStatus must be PENDING, ACTIVE, or DEACTIVATED.",
                });
                return;
            }
            updates.managerStatus = body.managerStatus as ValidManagerStatus;
        }

        if ("assignedStoreId" in body && body.assignedStoreId !== undefined) {
            if (
                body.assignedStoreId !== null &&
                typeof body.assignedStoreId !== "string"
            ) {
                res.status(400).json({
                    success: false,
                    message: "assignedStoreId must be a string or null.",
                });
                return;
            }
            updates.assignedStoreId = body.assignedStoreId;
        }

        if (Object.keys(updates).length === 0) {
            res.status(400).json({
                success: false,
                message:
                    "Provide managerStatus or assignedStoreId to update.",
            });
            return;
        }

        const manager = await managerService.updateAdminManager(
            managerId,
            updates,
        );

        res.status(200).json({
            success: true,
            message: "Manager updated successfully.",
            data: manager,
        });
    } catch (error) {
        if (error instanceof ManagerServiceError) {
            res.status(error.statusCode).json({
                success: false,
                message: error.message,
            });
            return;
        }
        next(error);
    }
};

export const ManagerController = {
    getAdminManagers,
    updateAdminManager,
};
