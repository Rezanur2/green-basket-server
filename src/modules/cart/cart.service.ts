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

function parsePositiveQty(value: unknown) {
    if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < 1
    ) {
        throw new CartServiceError(400, "Quantity must be a positive integer.");
    }

    return value;
}

async function getAvailableProduct(
    productId: ObjectId,
    session?: ClientSession,
) {
    const product = await productCollection.findOne(
        { _id: productId, isDeleted: false },
        { session },
    );

    if (!product) {
        throw new CartServiceError(404, "Product not found.");
    }

    const findStore = () =>
        storeCollection.findOne(
            { _id: product.storeId, isActive: true },
            { projection: { _id: 1 }, session },
        );

    const findCategory = () =>
        categoryCollection.findOne(
            { _id: product.categoryId, isActive: true },
            { projection: { _id: 1 }, session },
        );

    let store;
    let category;
    if (session) {
        store = await findStore();
        category = await findCategory();
    } else {
        [store, category] = await Promise.all([findStore(), findCategory()]);
    }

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
                items: [],
                checkoutVersion: 0,
                updatedAt: new Date(),
            },
        },
        { upsert: true, returnDocument: "after", session },
    );
}

const loadCustomerCart = async (
    customerIdValue: string,
    session?: ClientSession,
): Promise<CartResponse> => {
    const customerId = parseObjectId(customerIdValue, "customerId");
    const cart = await cartCollection.findOne({ customerId }, { session });

    if (!cart || cart.items.length === 0) {
        return {
            id: cart?._id.toString() ?? null,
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
        .find({ _id: { $in: productIds } }, {session})
        .toArray();

    const storeIds = products.map((product) => product.storeId);
    const categoryIds = products.map((product) => product.categoryId);

    const findStores = () =>
        storeCollection
            .find(
                { _id: { $in: storeIds } },
                { projection: { name: 1, isActive: 1 }, session },
            )
            .toArray();

    const findCategories = () =>
        categoryCollection
            .find(
                { _id: { $in: categoryIds } },
                { projection: { isActive: 1 }, session },
            )
            .toArray();

    let stores;
    let categories;
    if (session) {
        stores = await findStores();
        categories = await findCategories();
    } else {
        [stores, categories] = await Promise.all([
            findStores(),
            findCategories(),
        ]);
    }

    const productMap = new Map(
        products.map((product) => [product._id.toString(), product]),
    );

    const storeMap = new Map(
        stores.map((store) => [store._id.toString(), store]),
    );

    const categoryMap = new Map(
        categories.map((category) => [category._id.toString(), category]),
    );

    const warnings: CartWarning[] = [];
    const items: CartItemResponse[] = [];
    let totalQty = 0;
    let subtotalMinor = 0;
    let discountMinor = 0;

    for (const item of cart.items) {
        const productIdString = item.productId.toString();
        const product = productMap.get(productIdString);
        const store = product ? storeMap.get(product.storeId.toString()) : undefined;
        const category = product
            ? categoryMap.get(product.categoryId.toString())
            : undefined;

        const productActive =
            !!product &&
            !product.isDeleted &&
            store?.isActive === true &&
            category?.isActive === true;

        const availableStock = productActive ? product.stock : 0;
        const isAvailable = productActive && availableStock >= item.qty;

        if (!productActive || availableStock <= 0) {
            warnings.push({
                productId: productIdString,
                code: "UNAVAILABLE",
                message: `${product?.name ?? "Item"} is currently unavailable.`,
                availableStock: 0,
            });
        } else if (item.qty > availableStock) {
            warnings.push({
                productId: productIdString,
                code: "INSUFFICIENT_STOCK",
                message: `Only ${availableStock} unit(s) of ${product?.name ?? "Item"} left in stock.`,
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
            productId: productIdString,
            name: product?.name ?? "Unavailable product",
            imageUrl: product?.imageUrl ?? "",
            unit: product?.unit ?? "",
            storeId: product?.storeId.toString() ?? "",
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

    return {
        id: cart._id.toString(),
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

    const session = client.startSession();
    try {
        await session.withTransaction(async () => {
            const product = await getAvailableProduct(productId, session);

            const cart = await getOrCreateCart(customerId, session);
            if (!cart) {
                throw new CartServiceError(500, "Unable to load cart.");
            }

            const now = new Date();
            const existingItem = cart.items.find((item) =>
                item.productId.equals(productId),
            );
            const nextQty = (existingItem?.qty ?? 0) + qty;

            if (nextQty > product.stock) {
                throw new CartServiceError(
                    409,
                    product.stock <= 0
                        ? "Product is out of stock."
                        : `Only ${product.stock} unit(s) available in stock.`,
                );
            }

            if (existingItem) {
                existingItem.qty = nextQty;
            } else {
                cart.items.push({
                    productId,
                    qty,
                    addedAt: now,
                });
            }

            await cartCollection.updateOne(
                { _id: cart._id },
                {
                    $set: {
                        items: cart.items,
                        updatedAt: now,
                    },
                    $unset: { storeId: "" },
                },
                { session },
            );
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
            $unset: { storeId: "" },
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
            $unset: { storeId: "" },
        },
        { returnDocument: "after" },
    );

    if (!updatedCart) {
        throw new CartServiceError(404, "Item not found in cart.");
    }

    return loadCustomerCart(customerIdValue);
};

export default {
    loadCustomerCart,
    addCartItem,
    updateCartItemQty,
    removeCartItem,
};
