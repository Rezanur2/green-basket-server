import Stripe from "stripe";
import { env } from "../../config/env.ts";
import { getStripe } from "../../config/stripe.ts";
import type { OrderRecord } from "./order.model.ts";

const RESERVATION_TTL_SECONDS = 35 * 60;
const STRIPE_MIN_EXPIRY_SECONDS = 30 * 60;

export function assertStripeConfigured() {
    getStripe();
}

export function isDefinitiveStripeCreationError(error: unknown): boolean {
    if (!(error instanceof Stripe.errors.StripeError)) {
        return false;
    }

    if (error instanceof Stripe.errors.StripeIdempotencyError) {
        return false;
    }

    if (
        error instanceof Stripe.errors.StripeAuthenticationError ||
        error instanceof Stripe.errors.StripePermissionError
    ) {
        return true;
    }

    if (error instanceof Stripe.errors.StripeInvalidRequestError) {
        return error.statusCode === 400 && error.code !== "lock_timeout";
    }

    return false;
}

export function getDeterministicExpirySeconds(createdAt: Date) {
    return Math.floor(createdAt.getTime() / 1000) + RESERVATION_TTL_SECONDS;
}

export function isWithinSafeStripeCreationWindow(createdAt: Date) {
    const expiresAtSeconds = getDeterministicExpirySeconds(createdAt);
    const nowSeconds = Math.floor(Date.now() / 1000);
    return expiresAtSeconds - nowSeconds >= STRIPE_MIN_EXPIRY_SECONDS;
}

function buildLineItems(
    orders: OrderRecord[],
): Stripe.Checkout.SessionCreateParams.LineItem[] {
    const sortedOrders = [...orders].sort((a, b) =>
        a._id.toString().localeCompare(b._id.toString()),
    );
    const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = [];

    for (const order of sortedOrders) {
        const sortedItems = [...order.items].sort(
            (a, b) =>
                a.productId.toString().localeCompare(b.productId.toString()) ||
                a.cartItemAddedAt.getTime() - b.cartItemAddedAt.getTime(),
        );

        for (const item of sortedItems) {
            const unitAmount = item.discountPriceMinor ?? item.unitPriceMinor;
            lineItems.push({
                price_data: {
                    currency: "bdt",
                    unit_amount: unitAmount,
                    product_data: {
                        name: item.name,
                        description: order.storeName || undefined,
                    },
                },
                quantity: item.qty,
            });
        }

        if (order.deliveryFeeMinor > 0) {
            lineItems.push({
                price_data: {
                    currency: "bdt",
                    unit_amount: order.deliveryFeeMinor,
                    product_data: {
                        name: order.storeName
                            ? `Delivery fee (${order.storeName})`
                            : "Delivery fee",
                    },
                },
                quantity: 1,
            });
        }
    }

    return lineItems;
}

function verifyStripeSessionForCheckout(
    session: Stripe.Checkout.Session,
    orders: OrderRecord[],
) {
    const firstOrder = orders[0];
    if (!firstOrder) {
        throw new Error("Missing checkout orders.");
    }

    const expectedTotalMinor = orders.reduce(
        (sum, order) => sum + order.totalMinor,
        0,
    );

    if (
        session.mode !== "payment" ||
        session.livemode !== false ||
        session.currency?.toLowerCase() !== "bdt" ||
        session.amount_total !== expectedTotalMinor ||
        session.metadata?.checkoutId !== firstOrder.checkoutId
    ) {
        throw new Error("Stripe session verification failed.");
    }
}

export async function createCombinedCheckoutSession(
    orders: OrderRecord[],
    idempotencyKey: string,
) {
    const firstOrder = orders[0];
    if (!firstOrder) {
        throw new Error("Cannot create Stripe session without orders.");
    }

    const checkoutId = firstOrder.checkoutId;
    const expiresAtSeconds = getDeterministicExpirySeconds(firstOrder.createdAt);

    const stripe = getStripe();
    const session = await stripe.checkout.sessions.create(
        {
            mode: "payment",
            allowed_payment_method_types: ["card"],
            line_items: buildLineItems(orders),
            success_url: `${env.clientUrl}/success?checkoutId=${encodeURIComponent(checkoutId)}&session_id={CHECKOUT_SESSION_ID}`,
            cancel_url: `${env.clientUrl}/cancel?checkoutId=${encodeURIComponent(checkoutId)}`,
            expires_at: expiresAtSeconds,
            metadata: {
                checkoutId,
                customerId: firstOrder.customerId.toString(),
            },
        },
        {
            idempotencyKey,
        },
    );

    verifyStripeSessionForCheckout(session, orders);

    if (session.status !== "open" || !session.url) {
        throw new Error("Stripe session is not open for payment.");
    }

    return {
        stripeSessionId: session.id,
        checkoutUrl: session.url,
        reservationExpiresAt: new Date(
            (session.expires_at ?? expiresAtSeconds) * 1000,
        ),
    };
}

export async function retrieveExistingCheckoutSession(
    stripeSessionId: string,
    orders: OrderRecord[],
): Promise<
    | { status: "open"; checkoutUrl: string }
    | { status: "complete" }
    | { status: "expired" }
> {
    const stripe = getStripe();
    const session = await stripe.checkout.sessions.retrieve(stripeSessionId);

    verifyStripeSessionForCheckout(session, orders);

    if (session.status === "open" && session.url) {
        return { status: "open", checkoutUrl: session.url };
    }

    if (session.status === "complete") {
        return { status: "complete" };
    }

    return { status: "expired" };
}
