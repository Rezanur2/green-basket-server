import Stripe from "stripe";
import type { ObjectId } from "mongodb";
import { client } from "../../config/db.ts";
import { getStripe } from "../../config/stripe.ts";
import { orderCollection, type OrderRecord } from "../order/order.model.ts";
import { OrderServiceError } from "../order/order.service.ts";
import { paymentCollection } from "../payment/payment.model.ts";

const MAX_REFUND_LIST_PAGES = 20;
const IDEMPOTENCY_WINDOW_MS = 23 * 60 * 60 * 1000;

const DEFINITIVE_REFUND_INVALID_CODES = new Set([
    "amount_too_large",
    "charge_already_reversed",
    "charge_disputed",
    "parameter_invalid_integer",
    "resource_missing",
]);

const KNOWN_STRIPE_REFUND_STATUSES = new Set([
    "succeeded",
    "pending",
    "requires_action",
    "failed",
    "canceled",
]);

type RefundOutcomeStatus = "REFUNDED" | "REFUND_PENDING" | "REFUND_FAILED";

export function isPotentiallyDefinitiveStripeRefundError(error: unknown): boolean {
    if (!(error instanceof Stripe.errors.StripeInvalidRequestError)) {
        return false;
    }

    return (
        error.statusCode === 400 &&
        typeof error.code === "string" &&
        DEFINITIVE_REFUND_INVALID_CODES.has(error.code)
    );
}

function extractRefundPaymentIntentId(
    paymentIntent: string | Stripe.PaymentIntent | null,
) {
    if (!paymentIntent) return null;
    if (typeof paymentIntent === "string") return paymentIntent;
    return paymentIntent.id;
}

function parseRefundAttemptMetadata(rawAttempt: string | undefined): number {
    if (typeof rawAttempt !== "string" || !/^[1-9]\d*$/.test(rawAttempt)) {
        throw new Error("Missing or malformed refundAttempt metadata.");
    }
    const parsed = Number(rawAttempt);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new Error("Invalid refundAttempt metadata.");
    }
    return parsed;
}

export function verifyStripeRefundForOrder(
    refund: Stripe.Refund,
    order: OrderRecord,
    paymentIntentId: string,
    maxAllowedAttempt: number,
    exactAttempt?: number,
) {
    const refundPaymentIntentId = extractRefundPaymentIntentId(
        refund.payment_intent,
    );

    if (
        refund.amount !== order.totalMinor ||
        refund.currency?.toLowerCase() !== order.currency.toLowerCase() ||
        refundPaymentIntentId !== paymentIntentId ||
        refund.metadata?.orderId !== order._id.toString() ||
        refund.metadata?.checkoutId !== order.checkoutId
    ) {
        throw new Error("Stripe refund verification failed.");
    }

    const parsedAttempt = parseRefundAttemptMetadata(
        refund.metadata?.refundAttempt,
    );

    if (parsedAttempt > maxAllowedAttempt) {
        throw new Error("Stripe refund metadata contains future attempt.");
    }

    if (exactAttempt !== undefined && parsedAttempt !== exactAttempt) {
        throw new Error("Stripe refund attempt metadata mismatch.");
    }

    return parsedAttempt;
}

export async function findExistingStripeRefundForOrder(
    order: OrderRecord,
    paymentIntentId: string,
    currentAttempt: number,
    existingRefundId?: string | null,
): Promise<Stripe.Refund | null> {
    const stripe = getStripe();
    const candidates: Array<{ refund: Stripe.Refund; attempt: number }> = [];
    let startingAfter: string | undefined;
    let isComplete = false;

    for (let pageCount = 0; pageCount < MAX_REFUND_LIST_PAGES; pageCount++) {
        const page = await stripe.refunds.list({
            payment_intent: paymentIntentId,
            limit: 100,
            ...(startingAfter ? { starting_after: startingAfter } : {}),
        });

        for (const refund of page.data) {
            const matchesOrderMeta =
                refund.metadata?.orderId === order._id.toString();
            const matchesId = Boolean(
                existingRefundId && refund.id === existingRefundId,
            );
            if (matchesOrderMeta || matchesId) {
                if (
                    typeof refund.status !== "string" ||
                    !KNOWN_STRIPE_REFUND_STATUSES.has(refund.status)
                ) {
                    throw new Error("Stripe refund has unexpected status.");
                }
                const attempt = verifyStripeRefundForOrder(
                    refund,
                    order,
                    paymentIntentId,
                    currentAttempt,
                );
                candidates.push({ refund, attempt });
            }
        }

        if (!page.has_more) {
            isComplete = true;
            break;
        }

        const lastRefund = page.data[page.data.length - 1];
        if (!lastRefund) {
            throw new Error("Incomplete Stripe refund pagination.");
        }
        startingAfter = lastRefund.id;
    }

    if (!isComplete) {
        throw new Error("Stripe refund lookup exceeded page limit.");
    }

    if (
        existingRefundId &&
        !candidates.some(({ refund }) => refund.id === existingRefundId)
    ) {
        throw new Error(
            "Previously recorded Stripe refund ID could not be verified.",
        );
    }

    const succeeded = candidates.filter(
        ({ refund }) => refund.status === "succeeded",
    );
    const active = candidates.filter(
        ({ refund }) =>
            refund.status === "pending" || refund.status === "requires_action",
    );

    if (succeeded.length > 1) {
        throw new Error("Conflicting succeeded Stripe refunds found for order.");
    }
    if (active.length > 1) {
        throw new Error("Conflicting active Stripe refunds found for order.");
    }
    if (succeeded.length >= 1 && active.length >= 1) {
        throw new Error(
            "Conflicting succeeded and active Stripe refunds found for order.",
        );
    }

    if (succeeded.length === 1) {
        return succeeded[0]!.refund;
    }
    if (active.length === 1) {
        return active[0]!.refund;
    }

    const currentAttemptFailed = candidates.filter(
        ({ refund, attempt }) =>
            (refund.status === "failed" || refund.status === "canceled") &&
            attempt === currentAttempt,
    );
    if (currentAttemptFailed.length > 1) {
        throw new Error("Conflicting failed Stripe refunds for current attempt.");
    }

    return currentAttemptFailed[0]?.refund ?? null;
}

function mapStripeRefundStatus(
    status: string | null | undefined,
): { paymentStatus: RefundOutcomeStatus; failureReason: string } {
    if (status === "succeeded") {
        return { paymentStatus: "REFUNDED", failureReason: "" };
    }
    if (status === "failed" || status === "canceled") {
        return {
            paymentStatus: "REFUND_FAILED",
            failureReason: "Refund could not be completed by payment provider.",
        };
    }
    return { paymentStatus: "REFUND_PENDING", failureReason: "" };
}

export async function persistRefundStatus(
    orderId: ObjectId,
    refundPaymentId: ObjectId,
    expectedAttempt: number,
    status: RefundOutcomeStatus,
    transactionId: string | null,
    failureReason: string,
): Promise<boolean> {
    const now = new Date();
    const session = client.startSession();
    let updated = false;

    try {
        await session.withTransaction(async () => {
            const paymentUpdate = await paymentCollection.updateOne(
                {
                    _id: refundPaymentId,
                    orderId,
                    type: "REFUND",
                    refundAttempt: expectedAttempt,
                    status: { $in: ["REFUND_PENDING", "REFUND_FAILED"] },
                },
                {
                    $set: {
                        status,
                        transactionId,
                        failureReason,
                        updatedAt: now,
                    },
                },
                { session },
            );

            if (paymentUpdate.modifiedCount !== 1) {
                throw new Error("Stale or ineligible REFUND payment update.");
            }

            const orderUpdate = await orderCollection.updateOne(
                {
                    _id: orderId,
                    orderStatus: "CANCELLED",
                    stockState: "RESTORED",
                    paymentMethod: "STRIPE",
                    paymentStatus: { $in: ["REFUND_PENDING", "REFUND_FAILED"] },
                },
                {
                    $set: {
                        paymentStatus: status,
                        updatedAt: now,
                    },
                },
                { session },
            );

            if (orderUpdate.modifiedCount !== 1) {
                throw new Error("Order update mismatch during refund persistence.");
            }

            updated = true;
        });
    } catch {
        return false;
    } finally {
        await session.endSession();
    }

    return updated;
}

function isWithinRefundIdempotencyWindow(attemptStartedAt: Date | undefined) {
    if (
        !(attemptStartedAt instanceof Date) ||
        Number.isNaN(attemptStartedAt.getTime())
    ) {
        return false;
    }
    const ageMs = Date.now() - attemptStartedAt.getTime();
    return ageMs >= 0 && ageMs < IDEMPOTENCY_WINDOW_MS;
}

export async function reconcileOrExecuteOrderRefund(orderId: ObjectId) {
    const order = (await orderCollection.findOne({
        _id: orderId,
    })) as OrderRecord | null;
    if (
        !order ||
        order.paymentMethod !== "STRIPE" ||
        order.orderStatus !== "CANCELLED" ||
        order.stockState !== "RESTORED" ||
        (order.paymentStatus !== "REFUND_PENDING" &&
            order.paymentStatus !== "REFUND_FAILED" &&
            order.paymentStatus !== "REFUNDED")
    ) {
        return;
    }

    const [chargePayment, refundPayment] = await Promise.all([
        paymentCollection.findOne({ orderId, type: "CHARGE" }),
        paymentCollection.findOne({ orderId, type: "REFUND" }),
    ]);

    if (
        !chargePayment ||
        chargePayment.provider !== "STRIPE" ||
        chargePayment.status !== "PAID" ||
        chargePayment.amountMinor !== order.totalMinor ||
        chargePayment.currency !== order.currency ||
        chargePayment.checkoutId !== order.checkoutId ||
        !chargePayment.customerId.equals(order.customerId) ||
        !chargePayment.storeId.equals(order.storeId) ||
        typeof chargePayment.transactionId !== "string" ||
        !chargePayment.transactionId.trim()
    ) {
        return;
    }

    if (
        !refundPayment ||
        !refundPayment._id ||
        refundPayment.provider !== "STRIPE" ||
        refundPayment.amountMinor !== order.totalMinor ||
        refundPayment.currency !== order.currency ||
        refundPayment.checkoutId !== order.checkoutId ||
        !refundPayment.customerId.equals(order.customerId) ||
        !refundPayment.storeId.equals(order.storeId)
    ) {
        return;
    }

    const refundAttempt = refundPayment.refundAttempt;
    if (
        typeof refundAttempt !== "number" ||
        !Number.isSafeInteger(refundAttempt) ||
        refundAttempt < 1
    ) {
        return;
    }

    if (refundPayment.status === "REFUNDED") {
        if (order.paymentStatus !== "REFUNDED") {
            await orderCollection.updateOne(
                {
                    _id: orderId,
                    orderStatus: "CANCELLED",
                    stockState: "RESTORED",
                    paymentStatus: { $in: ["REFUND_PENDING", "REFUND_FAILED"] },
                },
                { $set: { paymentStatus: "REFUNDED", updatedAt: new Date() } },
            );
        }
        return;
    }

    const paymentIntentId = chargePayment.transactionId;

    try {
        const existingRefund = await findExistingStripeRefundForOrder(
            order,
            paymentIntentId,
            refundAttempt,
            refundPayment.transactionId,
        );

        if (existingRefund) {
            const mapped = mapStripeRefundStatus(existingRefund.status);
            await persistRefundStatus(
                orderId,
                refundPayment._id,
                refundAttempt,
                mapped.paymentStatus,
                existingRefund.id,
                mapped.failureReason,
            );
            return;
        }
    } catch {
        // Ambiguous lookup or conflicting refunds: preserve REFUND_PENDING and same refundAttempt.
        return;
    }

    if (refundPayment.status !== "REFUND_PENDING") {
        return;
    }

    const attemptStartedAt =
        refundPayment.refundAttemptStartedAt ??
        (refundAttempt === 1 ? refundPayment.recordedAt : undefined);
    if (!isWithinRefundIdempotencyWindow(attemptStartedAt)) {
        return;
    }

    const stripe = getStripe();

    try {
        const createdRefund = await stripe.refunds.create(
            {
                payment_intent: paymentIntentId,
                amount: order.totalMinor,
                metadata: {
                    orderId: orderId.toString(),
                    checkoutId: order.checkoutId,
                    orderNumber: order.orderNumber,
                    refundAttempt: String(refundAttempt),
                },
            },
            {
                idempotencyKey: `refund-${orderId.toString()}-${refundAttempt}`,
            },
        );

        verifyStripeRefundForOrder(
            createdRefund,
            order,
            paymentIntentId,
            refundAttempt,
            refundAttempt,
        );
        if (
            typeof createdRefund.status !== "string" ||
            !KNOWN_STRIPE_REFUND_STATUSES.has(createdRefund.status)
        ) {
            return;
        }
        const mapped = mapStripeRefundStatus(createdRefund.status);
        await persistRefundStatus(
            orderId,
            refundPayment._id,
            refundAttempt,
            mapped.paymentStatus,
            createdRefund.id,
            mapped.failureReason,
        );
    } catch (error) {
        if (!isPotentiallyDefinitiveStripeRefundError(error)) {
            return;
        }

        try {
            const recheckedRefund = await findExistingStripeRefundForOrder(
                order,
                paymentIntentId,
                refundAttempt,
                refundPayment.transactionId,
            );
            if (recheckedRefund) {
                const mapped = mapStripeRefundStatus(recheckedRefund.status);
                await persistRefundStatus(
                    orderId,
                    refundPayment._id,
                    refundAttempt,
                    mapped.paymentStatus,
                    recheckedRefund.id,
                    mapped.failureReason,
                );
                return;
            }
        } catch {
            return;
        }

        await persistRefundStatus(
            orderId,
            refundPayment._id,
            refundAttempt,
            "REFUND_FAILED",
            refundPayment.transactionId ?? null,
            "Refund request was rejected by payment provider.",
        );
    }
}

export async function authorizeAndExecuteAdminRefundRetry(
    orderId: ObjectId,
): Promise<{ reconciledExisting: boolean }> {
    const order = (await orderCollection.findOne({
        _id: orderId,
    })) as OrderRecord | null;

    if (!order) {
        throw new OrderServiceError(404, "Order not found.");
    }

    if (
        order.paymentMethod !== "STRIPE" ||
        order.orderStatus !== "CANCELLED" ||
        order.stockState !== "RESTORED" ||
        order.paymentStatus !== "REFUND_FAILED"
    ) {
        throw new OrderServiceError(
            409,
            "Only cancelled Stripe orders in REFUND_FAILED status can be retried.",
        );
    }

    const [chargePayment, refundPayment] = await Promise.all([
        paymentCollection.findOne({ orderId, type: "CHARGE" }),
        paymentCollection.findOne({ orderId, type: "REFUND" }),
    ]);

    if (
        !chargePayment ||
        chargePayment.provider !== "STRIPE" ||
        chargePayment.status !== "PAID" ||
        chargePayment.amountMinor !== order.totalMinor ||
        chargePayment.currency !== order.currency ||
        chargePayment.checkoutId !== order.checkoutId ||
        !chargePayment.customerId.equals(order.customerId) ||
        !chargePayment.storeId.equals(order.storeId) ||
        typeof chargePayment.transactionId !== "string" ||
        !chargePayment.transactionId.trim()
    ) {
        throw new OrderServiceError(
            409,
            "Paid Stripe charge allocation is missing or inconsistent.",
        );
    }

    if (
        !refundPayment ||
        !refundPayment._id ||
        refundPayment.provider !== "STRIPE" ||
        refundPayment.status !== "REFUND_FAILED" ||
        refundPayment.amountMinor !== order.totalMinor ||
        refundPayment.currency !== order.currency ||
        refundPayment.checkoutId !== order.checkoutId ||
        !refundPayment.customerId.equals(order.customerId) ||
        !refundPayment.storeId.equals(order.storeId)
    ) {
        throw new OrderServiceError(
            409,
            "Refund allocation is not eligible for retry.",
        );
    }

    const currentAttempt = refundPayment.refundAttempt;
    if (
        typeof currentAttempt !== "number" ||
        !Number.isSafeInteger(currentAttempt) ||
        currentAttempt < 1
    ) {
        throw new OrderServiceError(
            409,
            "Refund attempt counter is invalid.",
        );
    }

    const paymentIntentId = chargePayment.transactionId;
    let existingRefund: Stripe.Refund | null;
    try {
        existingRefund = await findExistingStripeRefundForOrder(
            order,
            paymentIntentId,
            currentAttempt,
            refundPayment.transactionId,
        );
    } catch {
        throw new OrderServiceError(
            503,
            "Unable to verify existing Stripe refund state. Please retry later.",
            "STRIPE_UNAVAILABLE",
        );
    }

    if (
        existingRefund &&
        (existingRefund.status === "succeeded" ||
            existingRefund.status === "pending" ||
            existingRefund.status === "requires_action")
    ) {
        const mapped = mapStripeRefundStatus(existingRefund.status);
        const persisted = await persistRefundStatus(
            orderId,
            refundPayment._id,
            currentAttempt,
            mapped.paymentStatus,
            existingRefund.id,
            mapped.failureReason,
        );
        if (!persisted) {
            throw new OrderServiceError(
                409,
                "Refund state was updated concurrently. Please refresh.",
            );
        }
        return { reconciledExisting: true };
    }

    const nextAttempt = currentAttempt + 1;
    if (!Number.isSafeInteger(nextAttempt) || nextAttempt < 1) {
        throw new OrderServiceError(
            409,
            "Refund attempt counter overflowed.",
        );
    }
    const now = new Date();
    const session = client.startSession();

    try {
        await session.withTransaction(async () => {
            const paymentUpdate = await paymentCollection.updateOne(
                {
                    _id: refundPayment._id,
                    orderId,
                    type: "REFUND",
                    status: "REFUND_FAILED",
                    refundAttempt: currentAttempt,
                },
                {
                    $set: {
                        status: "REFUND_PENDING",
                        refundAttempt: nextAttempt,
                        refundAttemptStartedAt: now,
                        failureReason: "",
                        updatedAt: now,
                    },
                },
                { session },
            );

            if (paymentUpdate.modifiedCount !== 1) {
                throw new OrderServiceError(
                    409,
                    "Refund retry was processed concurrently. Please refresh.",
                );
            }

            const orderUpdate = await orderCollection.updateOne(
                {
                    _id: orderId,
                    orderStatus: "CANCELLED",
                    stockState: "RESTORED",
                    paymentMethod: "STRIPE",
                    paymentStatus: "REFUND_FAILED",
                },
                {
                    $set: {
                        paymentStatus: "REFUND_PENDING",
                        updatedAt: now,
                    },
                },
                { session },
            );

            if (orderUpdate.modifiedCount !== 1) {
                throw new OrderServiceError(
                    409,
                    "Order refund state was updated concurrently. Please refresh.",
                );
            }
        });
    } finally {
        await session.endSession();
    }

    await reconcileOrExecuteOrderRefund(orderId);
    return { reconciledExisting: false };
}
