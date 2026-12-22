import type { NextFunction, Request, Response } from "express";
import storeService, { StoreServiceError, toStoreSlug } from "./store.service.ts";

function isValidHttpUrl(value: string) {
    try {
        const parsed = new URL(value);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
        return false;
    }
}

function readOptionalString(value: unknown, fieldName: string): string {
    if (value === undefined || value === null) return "";
    if (typeof value !== "string") {
        throw new StoreServiceError(400, `${fieldName} must be a string.`);
    }
    return value.trim();
}

const createStore = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const rawName = req.body?.name;
        if (typeof rawName !== "string") {
            res.status(400).json({
                success: false,
                message: "Store name is required.",
            });
            return;
        }

        const name = rawName.trim();
        if (name.length < 2 || name.length > 100) {
            res.status(400).json({
                success: false,
                message: "Store name must be between 2 and 100 characters.",
            });
            return;
        }

        if (!toStoreSlug(name)) {
            res.status(400).json({
                success: false,
                message: "Store name must include letters or numbers.",
            });
            return;
        }

        const logoUrl = readOptionalString(req.body?.logoUrl, "Logo URL");
        if (logoUrl && !isValidHttpUrl(logoUrl)) {
            res.status(400).json({
                success: false,
                message: "Logo URL must be a valid http or https URL.",
            });
            return;
        }

        const description = readOptionalString(
            req.body?.description,
            "Description",
        );
        if (description.length > 500) {
            res.status(400).json({
                success: false,
                message: "Description must be 500 characters or fewer.",
            });
            return;
        }

        const address = readOptionalString(req.body?.address, "Address");
        if (address.length > 250) {
            res.status(400).json({
                success: false,
                message: "Address must be 250 characters or fewer.",
            });
            return;
        }

        const phone = readOptionalString(req.body?.phone, "Phone");
        const digitCount = phone.match(/\d/g)?.length ?? 0;
        if (phone && (!/^[+\d\s()-]{6,25}$/.test(phone) || digitCount < 6)) {
            res.status(400).json({
                success: false,
                message: "Phone number format is invalid.",
            });
            return;
        }

        const actingAdminId = String(res.locals.user?.id ?? "");
        const store = await storeService.createStore(
            {
                name,
                logoUrl,
                description,
                address,
                phone,
            },
            actingAdminId,
        );

        res.status(201).json({
            success: true,
            message: "Store created successfully.",
            data: store,
        });
    } catch (error) {
        if (error instanceof StoreServiceError) {
            res.status(error.statusCode).json({
                success: false,
                message: error.message,
            });
            return;
        }
        next(error);
    }
};

const getAdminStores = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const search =
            typeof req.query.search === "string" ? req.query.search : undefined;
        const rawIsActive =
            typeof req.query.isActive === "string"
                ? req.query.isActive.trim().toLowerCase()
                : "";

        let isActive: boolean | undefined;
        if (rawIsActive && rawIsActive !== "all") {
            if (rawIsActive === "true") {
                isActive = true;
            } else if (rawIsActive === "false") {
                isActive = false;
            } else {
                res.status(400).json({
                    success: false,
                    message: "Invalid isActive filter.",
                });
                return;
            }
        }

        const rawPage = Number(req.query.page ?? 1);
        const rawLimit = Number(req.query.limit ?? 8);
        const page =
            Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
        const limit =
            Number.isInteger(rawLimit) && rawLimit >= 1
                ? Math.min(rawLimit, 100)
                : 8;

        const result = await storeService.loadAdminStores({
            search,
            isActive,
            page,
            limit,
        });

        res.status(200).json({
            success: true,
            data: result.stores,
            meta: result.meta,
        });
    } catch (error) {
        next(error);
    }
};

export const StoreController = {
    getAdminStores,
    createStore,
};
