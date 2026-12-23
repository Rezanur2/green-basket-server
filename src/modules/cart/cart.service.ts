import { ObjectId, type ClientSession } from "mongodb";
import { client } from "../../config/db.ts";
import { categoryCollection } from "../category/category.model.ts";
import { productCollection } from "../product/product.model.ts";
import { storeCollection } from "../store/store.model.ts";
import {
    cartCollection,
    type AddCartItemInput,
    type CartItemResponse,
    type CartResponse,
    type CartWarning,
    type UpdateCartItemInput,
} from "./cart.model.ts";

export class CartServiceError extends Error {
    statusCode: number;
    code?: string;

    constructor(statusCode: number, message: string, code?: string) {
        super(message);
        this.statusCode = statusCode;
        this.code = code;
    }
}

function parseObjectId(value: unknown, fieldName: string): ObjectId {
    if (typeof value !== "string" || !ObjectId.isValid(value.trim())) {
        throw new CartServiceError(400, `Invalid ${fieldName}.`);
    }
    return new ObjectId(value.trim());
}

function parsePositiveQty(value: unknown): number {
    if (!Number.isSafeInteger(value) || (value as number) < 1) {
        throw new CartServiceError(400, "Quantity must be a positive integer.");
    }
    return value as number;
}

function uniqueObjectIds(ids: ObjectId[]): ObjectId[] {
    return [...new Map(ids.map((id) => [id.toString(), id])).values()];
}

async function getAvailableProduct(
    productId: ObjectId,
    session?: ClientSession,
) {
    const product = await productCollection.findOne(
        { _id: productId, isDeleted: false },
        session ? { session } : undefined,
    );
    if (!product) {
        throw new CartServiceError(404, "Product not found.");
    }

    const store = await storeCollection.findOne(
        { _id: product.storeId, isActive: true },
        { projection: { _id: 1 }, ...(session ? { session } : {}) },
    );
    const category = await categoryCollection.findOne(
        { _id: product.categoryId, isActive: true },
        { projection: { _id: 1 }, ...(session ? { session } : {}) },
    );

    if (!store || !category) {
        throw new CartServiceError(404, "Product is not available.");
    }

    return product;
}

async function getOrCreateCart(customerId: ObjectId, session: ClientSession) {
    return cartCollection.findOneAndUpdate(
        { customerId },
        {
            $setOnInsert: {
                customerId,
                storeId: null,
                items: [],
                updatedAt: new Date(),
            },
        },
        { upsert: true, returnDocument: "after", session },
    );
}

const loadCustomerCart = async (
    customerIdValue: string,
): Promise<CartResponse> => {
    const customerId = parseObjectId(customerIdValue, "customerId");
    const cart = await cartCollection.findOne({ customerId });

    if (!cart || cart.items.length === 0) {
        return {
            id: cart?._id.toString() ?? null,
            storeId: null,
            storeName: null,
            items: [],
            totalQty: 0,
            subtotalMinor: 0,
            discountMinor: 0,
            totalMinor: 0,
            warnings: [],
            updatedAt: cart?.updatedAt.toISOString() ?? null,
        };
    }

    const productIds = cart.items.map((item) => item.productId);
    const products = await productCollection
        .find({ _id: { $in: productIds } })
        .toArray();

    const storeIds = uniqueObjectIds([
        ...products.map((p) => p.storeId),
        ...(cart.storeId ? [cart.storeId] : []),
    ]);
    const categoryIds = uniqueObjectIds(products.map((p) => p.categoryId));

    const [stores, categories] = await Promise.all([
        storeCollection
            .find({ _id: { $in: storeIds } }, { projection: { name: 1, isActive: 1 } })
            .toArray(),
        categoryCollection
            .find({ _id: { $in: categoryIds } }, { projection: { isActive: 1 } })
            .toArray(),
    ]);

    const productMap = new Map(products.map((p) => [p._id.toString(), p]));
    const storeMap = new Map(stores.map((s) => [s._id.toString(), s]));
    const categoryMap = new Map(categories.map((c) => [c._id.toString(), c]));

    const warnings: CartWarning[] = [];
    const items: CartItemResponse[] = [];
    let totalQty = 0;
    let subtotalMinor = 0;
    let discountMinor = 0;

    for (const item of cart.items) {
        const productIdStr = item.productId.toString();
        const product = productMap.get(productIdStr);
        const store = product ? storeMap.get(product.storeId.toString()) : undefined;
        const category = product
            ? categoryMap.get(product.categoryId.toString())
            : undefined;

        const productActive =
            Boolean(product) &&
            !product!.isDeleted &&
            Boolean(store?.isActive) &&
            Boolean(category?.isActive);

        const availableStock = productActive ? product!.stock : 0;
        const isAvailable = productActive && availableStock >= item.qty;

        if (!productActive || availableStock <= 0) {
            warnings.push({
                productId: productIdStr,
                code: "UNAVAILABLE",
                message: `${product?.name ?? "Item"} is currently unavailable.`,
                availableStock: 0,
            });
        } else if (item.qty > availableStock) {
            warnings.push({
                productId: productIdStr,
                code: "INSUFFICIENT_STOCK",
                message: `Only ${availableStock} unit(s) of ${product!.name} left in stock.`,
                availableStock,
            });
        }

        const priceMinor = product?.priceMinor ?? 0;
        const effectivePriceMinor = product?.effectivePriceMinor ?? 0;
        const lineTotalMinor = effectivePriceMinor * item.qty;
        const lineDiscountMinor =
            Math.max(0, priceMinor - effectivePriceMinor) * item.qty;

        totalQty += item.qty;
        subtotalMinor += lineTotalMinor;
        discountMinor += lineDiscountMinor;

        items.push({
            productId: productIdStr,
            name: product?.name ?? "Unavailable product",
            imageUrl: product?.imageUrl ?? "",
            unit: product?.unit ?? "",
            storeId: product?.storeId.toString() ?? cart.storeId?.toString() ?? "",
            storeName: store?.name ?? "",
            priceMinor,
            discountPriceMinor: product?.discountPriceMinor ?? null,
            effectivePriceMinor,
            qty: item.qty,
            stock: availableStock,
            lineTotalMinor,
            lineDiscountMinor,
            isAvailable,
        });
    }

    const cartStore = cart.storeId ? storeMap.get(cart.storeId.toString()) : undefined;

    return {
        id: cart._id.toString(),
        storeId: cart.storeId?.toString() ?? null,
        storeName: cartStore?.name ?? null,
        items,
        totalQty,
        subtotalMinor,
        discountMinor,
        totalMinor: subtotalMinor,
        warnings,
        updatedAt: cart.updatedAt.toISOString(),
    };
};

const addCartItem = async (
    customerIdValue: string,
    input: AddCartItemInput,
): Promise<CartResponse> => {
    const customerId = parseObjectId(customerIdValue, "customerId");
    const productId = parseObjectId(input.productId, "productId");
    const qty = parsePositiveQty(input.qty);

    if (input.replaceCart !== undefined && typeof input.replaceCart !== "boolean") {
        throw new CartServiceError(400, "replaceCart must be a boolean.");
    }
    const replaceCart = input.replaceCart === true;

    const session = client.startSession();
    try {
        await session.withTransaction(async () => {
            const product = await getAvailableProduct(productId, session);
            if (product.stock <= 0) {
                throw new CartServiceError(409, "Product is out of stock.");
            }

            const cart = await getOrCreateCart(customerId, session);
            if (!cart) {
                throw new CartServiceError(500, "Unable to load cart.");
            }

            const now = new Date();
            const isDifferentStore =
                cart.storeId !== null &&
                cart.items.length > 0 &&
                !cart.storeId.equals(product.storeId);

            if (isDifferentStore) {
                if (!replaceCart) {
                    throw new CartServiceError(
                        409,
                        "Your cart contains items from another store. Replace cart to add this item.",
                        "STORE_MISMATCH",
                    );
                }

                if (qty > product.stock) {
                    throw new CartServiceError(
                        409,
                        `Only ${product.stock} unit(s) available in stock.`,
                    );
                }

                await cartCollection.updateOne(
                    { _id: cart._id },
                    {
                        $set: {
                            storeId: product.storeId,
                            items: [{ productId, qty, addedAt: now }],
                            updatedAt: now,
                        },
                    },
                    { session },
                );
                return;
            }

            const existingItem = cart.items.find((item) =>
                item.productId.equals(productId),
            );
            const nextQty = (existingItem?.qty ?? 0) + qty;

            if (nextQty > product.stock) {
                throw new CartServiceError(
                    409,
                    `Only ${product.stock} unit(s) available in stock.`,
                );
            }

            if (existingItem) {
                await cartCollection.updateOne(
                    { _id: cart._id, "items.productId": productId },
                    {
                        $set: {
                            "items.$.qty": nextQty,
                            updatedAt: now,
                        },
                    },
                    { session },
                );
            } else {
                await cartCollection.updateOne(
                    { _id: cart._id },
                    {
                        $set: {
                            storeId: product.storeId,
                            updatedAt: now,
                        },
                        $push: {
                            items: { productId, qty, addedAt: now },
                        },
                    },
                    { session },
                );
            }
        });
    } finally {
        await session.endSession();
    }

    return loadCustomerCart(customerIdValue);
};

const updateCartItemQty = async (
    customerIdValue: string,
    productIdValue: string,
    input: UpdateCartItemInput,
): Promise<CartResponse> => {
    const customerId = parseObjectId(customerIdValue, "customerId");
    const productId = parseObjectId(productIdValue, "productId");
    const qty = parsePositiveQty(input.qty);

    const product = await getAvailableProduct(productId);
    if (qty > product.stock) {
        throw new CartServiceError(
            409,
            `Only ${product.stock} unit(s) available in stock.`,
        );
    }

    const updatedCart = await cartCollection.findOneAndUpdate(
        { customerId, "items.productId": productId },
        {
            $set: {
                "items.$.qty": qty,
                updatedAt: new Date(),
            },
        },
    );

    if (!updatedCart) {
        throw new CartServiceError(404, "Item not found in cart.");
    }

    return loadCustomerCart(customerIdValue);
};

const removeCartItem = async (
    customerIdValue: string,
    productIdValue: string,
): Promise<CartResponse> => {
    const customerId = parseObjectId(customerIdValue, "customerId");
    const productId = parseObjectId(productIdValue, "productId");

    const updatedCart = await cartCollection.findOneAndUpdate(
        { customerId, "items.productId": productId },
        {
            $pull: { items: { productId } },
            $set: { updatedAt: new Date() },
        },
        { returnDocument: "after" },
    );

    if (!updatedCart) {
        throw new CartServiceError(404, "Item not found in cart.");
    }

    if (updatedCart.items.length === 0) {
        await cartCollection.updateOne(
            { _id: updatedCart._id, items: { $size: 0 } },
            { $set: { storeId: null } },
        );
    }

    return loadCustomerCart(customerIdValue);
};

export default {
    loadCustomerCart,
    addCartItem,
    updateCartItemQty,
    removeCartItem,
};
