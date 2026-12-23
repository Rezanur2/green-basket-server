import type { NextFunction, Request, Response } from "express";
import type { UpdateStoreInput } from "./store.model.ts";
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

function validateStoreName(rawName: unknown): string {
    if (typeof rawName !== "string") {
        throw new StoreServiceError(400, "Store name is required.");
    }
    const name = rawName.trim();
    if (name.length < 2 || name.length > 100) {
        throw new StoreServiceError(
            400,
            "Store name must be between 2 and 100 characters.",
        );
    }
    if (!toStoreSlug(name)) {
        throw new StoreServiceError(
            400,
            "Store name must include letters or numbers.",
        );
    }
    return name;
}

function validateLogoUrl(rawLogoUrl: unknown): string {
    const logoUrl = readOptionalString(rawLogoUrl, "Logo URL");
    if (logoUrl && !isValidHttpUrl(logoUrl)) {
        throw new StoreServiceError(
            400,
            "Logo URL must be a valid http or https URL.",
        );
    }
    return logoUrl;
}

function validateDescription(rawDescription: unknown): string {
    const description = readOptionalString(rawDescription, "Description");
    if (description.length > 500) {
        throw new StoreServiceError(
            400,
            "Description must be 500 characters or fewer.",
        );
    }
    return description;
}

function validateAddress(rawAddress: unknown): string {
    const address = readOptionalString(rawAddress, "Address");
    if (address.length > 250) {
        throw new StoreServiceError(
            400,
            "Address must be 250 characters or fewer.",
        );
    }
    return address;
}

function validatePhone(rawPhone: unknown): string {
    const phone = readOptionalString(rawPhone, "Phone");
    const digitCount = phone.match(/\d/g)?.length ?? 0;
    if (phone && (!/^[+\d\s()-]{6,25}$/.test(phone) || digitCount < 6)) {
        throw new StoreServiceError(400, "Phone number format is invalid.");
    }
    return phone;
}

const createStore = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const name = validateStoreName(req.body?.name);
        const logoUrl = validateLogoUrl(req.body?.logoUrl);
        const description = validateDescription(req.body?.description);
        const address = validateAddress(req.body?.address);
        const phone = validatePhone(req.body?.phone);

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

const updateStore = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        const storeId = Array.isArray(req.params.id)
            ? req.params.id[0]
            : req.params.id;
        if (!storeId) {
            res.status(400).json({
                success: false,
                message: "Store ID is required.",
            });
            return;
        }

        const body = req.body;
        if (!body || typeof body !== "object" || Array.isArray(body)) {
            throw new StoreServiceError(400, "Invalid request body.");
        }
        const updates: UpdateStoreInput = {};

        if ("name" in body && body.name !== undefined) {
            updates.name = validateStoreName(body.name);
        }
        if ("logoUrl" in body && body.logoUrl !== undefined) {
            updates.logoUrl = validateLogoUrl(body.logoUrl);
        }
        if ("description" in body && body.description !== undefined) {
            updates.description = validateDescription(body.description);
        }
        if ("address" in body && body.address !== undefined) {
            updates.address = validateAddress(body.address);
        }
        if ("phone" in body && body.phone !== undefined) {
            updates.phone = validatePhone(body.phone);
        }
        if ("isActive" in body && body.isActive !== undefined) {
            if (typeof body.isActive !== "boolean") {
                res.status(400).json({
                    success: false,
                    message: "isActive must be a boolean.",
                });
                return;
            }
            updates.isActive = body.isActive;
        }

        if (Object.keys(updates).length === 0) {
            res.status(400).json({
                success: false,
                message: "Provide at least one valid field to update.",
            });
            return;
        }

        const store = await storeService.updateStore(storeId, updates);

        res.status(200).json({
            success: true,
            message: "Store updated successfully.",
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

const getPublicStores = async (_req: Request, res: Response, next: NextFunction) => {
    try {
        const stores = await storeService.getPublicStores();
        res.status(200).json({ success: true, data: stores });
    } catch (error) {
        next(error);
    }
};

export const StoreController = {
    getPublicStores,
    getAdminStores,
    createStore,
    updateStore,
};
