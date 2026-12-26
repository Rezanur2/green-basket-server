import Stripe from "stripe";
import { env } from "../../config/env.ts";
import { getStripe } from "../../config/stripe.ts";
import type { OrderRecord } from "../order/order.model.ts";

const RESERVATION_TTL_SECONDS = 35 * 60;
const STRIPE_MIN_EXPIRY_SECONDS = 30 * 60;
const EXPIRY_CLOCK_BUFFER_SECONDS = 60;
const MAX_SESSION_LIST_PAGES = 50;
// Stripe keeps idempotency results for 24 hours; stay safely inside it.
const IDEMPOTENCY_PROBE_MAX_AGE_SECONDS = 23 * 60 * 60;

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

export function hasDeterministicExpiryPassed(createdAt: Date) {
    const expiresAtSeconds = getDeterministicExpirySeconds(createdAt);
    const nowSeconds = Math.floor(Date.now() / 1000);
    return nowSeconds > expiresAtSeconds + EXPIRY_CLOCK_BUFFER_SECONDS;
}

export function isWithinIdempotencyProbeWindow(createdAt: Date) {
    const ageSeconds = (Date.now() - createdAt.getTime()) / 1000;
    return ageSeconds < IDEMPOTENCY_PROBE_MAX_AGE_SECONDS;
}

export function extractPaymentIntentId(session: Stripe.Checkout.Session) {
    return typeof session.payment_intent === "string"
        ? session.payment_intent
        : session.payment_intent?.id ?? null;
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

export function verifyStripeSessionForCheckout(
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
        session.metadata?.checkoutId !== firstOrder.checkoutId ||
        !session.metadata?.customerId ||
        session.metadata.customerId !== firstOrder.customerId.toString()
    ) {
        throw new Error("Stripe session verification failed.");
    }
}

export interface StripeSessionEvidence {
    sessionId: string;
    checkoutId: string;
    customerId: string;
    amountTotal: number | null;
    currency: string | null;
    status: string | null;
    paymentStatus: string | null;
    paymentIntentId: string | null;
    expiresAt: Date | null;
}

export function buildSessionEvidence(
    session: Stripe.Checkout.Session,
): StripeSessionEvidence {
    return {
        sessionId: session.id,
        checkoutId: session.metadata?.checkoutId ?? "",
        customerId: session.metadata?.customerId ?? "",
        amountTotal: session.amount_total ?? null,
        currency: session.currency?.toLowerCase() ?? null,
        status: session.status ?? null,
        paymentStatus: session.payment_status ?? null,
        paymentIntentId: extractPaymentIntentId(session),
        expiresAt: session.expires_at
            ? new Date(session.expires_at * 1000)
            : null,
    };
}

// Same parameters for every attempt so Stripe idempotent replays match.
function buildSessionCreateParams(
    orders: OrderRecord[],
): Stripe.Checkout.SessionCreateParams {
    const firstOrder = orders[0];
    if (!firstOrder) {
        throw new Error("Cannot create Stripe session without orders.");
    }

    const checkoutId = firstOrder.checkoutId;

    return {
        mode: "payment",
        allowed_payment_method_types: ["card"],
        line_items: buildLineItems(orders),
        success_url: `${env.clientUrl}/success?checkoutId=${encodeURIComponent(checkoutId)}&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${env.clientUrl}/cancel?checkoutId=${encodeURIComponent(checkoutId)}`,
        expires_at: getDeterministicExpirySeconds(firstOrder.createdAt),
        metadata: {
            checkoutId,
            customerId: firstOrder.customerId.toString(),
        },
    };
}

// A 400 for these deterministic params means Stripe saved no result for
// this idempotency key, and identical params will keep failing.
export function isDeterministicStripeValidationError(error: unknown) {
    return (
        error instanceof Stripe.errors.StripeInvalidRequestError &&
        !(error instanceof Stripe.errors.StripeIdempotencyError) &&
        error.statusCode === 400 &&
        error.code !== "lock_timeout"
    );
}

// Replays the original create request after the deterministic expiry.
// A saved result returns the original session; otherwise Stripe rejects
// the past expires_at, proving no session exists for this key.
export async function probeCheckoutSessionCreation(
    orders: OrderRecord[],
    idempotencyKey: string,
): Promise<
    | { kind: "session"; session: Stripe.Checkout.Session }
    | { kind: "absent" }
> {
    const stripe = getStripe();

    try {
        const session = await stripe.checkout.sessions.create(
            buildSessionCreateParams(orders),
            { idempotencyKey },
        );
        verifyStripeSessionForCheckout(session, orders);
        return { kind: "session", session };
    } catch (error) {
        if (
            isDeterministicStripeValidationError(error) &&
            error instanceof Stripe.errors.StripeInvalidRequestError &&
            error.param === "expires_at"
        ) {
            return { kind: "absent" };
        }
        throw error;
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

    const expiresAtSeconds = getDeterministicExpirySeconds(firstOrder.createdAt);

    const stripe = getStripe();
    const session = await stripe.checkout.sessions.create(
        buildSessionCreateParams(orders),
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
): Promise<{
    status: "open" | "complete" | "expired";
    checkoutUrl: string | null;
    evidence: StripeSessionEvidence;
}> {
    const stripe = getStripe();
    const session = await stripe.checkout.sessions.retrieve(stripeSessionId);

    verifyStripeSessionForCheckout(session, orders);
    const evidence = buildSessionEvidence(session);

    if (session.status === "open") {
        if (!session.url) {
            throw new Error("Stripe session is open without a checkout URL.");
        }
        return { status: "open", checkoutUrl: session.url, evidence };
    }

    if (session.status === "complete") {
        return { status: "complete", checkoutUrl: null, evidence };
    }

    if (session.status === "expired") {
        return { status: "expired", checkoutUrl: null, evidence };
    }

    throw new Error(`Unexpected Stripe session status: ${String(session.status)}`);
}

export async function expireCheckoutSession(
    stripeSessionId: string,
    orders: OrderRecord[],
): Promise<StripeSessionEvidence> {
    const stripe = getStripe();
    const session = await stripe.checkout.sessions.expire(stripeSessionId);

    verifyStripeSessionForCheckout(session, orders);
    const evidence = buildSessionEvidence(session);

    if (session.status !== "expired" || evidence.paymentStatus !== "unpaid") {
        throw new Error("Stripe session could not be confirmed as expired.");
    }

    return evidence;
}

export async function findCheckoutSessionByCheckoutId(
    checkoutId: string,
    createdAt: Date,
) {
    const stripe = getStripe();
    const createdAfterSeconds = Math.max(
        0,
        Math.floor(createdAt.getTime() / 1000) - 60,
    );
    const matches: Stripe.Checkout.Session[] = [];
    let startingAfter: string | undefined;
    let isComplete = false;

    for (let pageCount = 0; pageCount < MAX_SESSION_LIST_PAGES; pageCount++) {
        const page = await stripe.checkout.sessions.list({
            limit: 100,
            created: { gte: createdAfterSeconds },
            ...(startingAfter ? { starting_after: startingAfter } : {}),
        });

        for (const session of page.data) {
            if (session.metadata?.checkoutId === checkoutId) {
                matches.push(session);
            }
        }

        if (!page.has_more) {
            isComplete = true;
            break;
        }

        const lastSession = page.data[page.data.length - 1];
        if (!lastSession) {
            throw new Error("Incomplete Stripe session pagination.");
        }
        startingAfter = lastSession.id;
    }

    if (!isComplete) {
        throw new Error("Stripe session lookup exceeded the page limit.");
    }

    if (matches.length > 1) {
        throw new Error("Conflicting Stripe checkout sessions found.");
    }

    return matches[0] ?? null;
}
