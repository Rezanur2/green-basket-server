import Stripe from "stripe";
import { MongoServerError } from "mongodb";
import { env } from "../../config/env.ts";
import { getStripe } from "../../config/stripe.ts";
import { orderCollection } from "../order/order.model.ts";
import orderService, { OrderServiceError } from "../order/order.service.ts";
import {
    buildSessionEvidence,
    retrieveExistingCheckoutSession,
    verifyStripeSessionForCheckout,
} from "./stripe-checkout.service.ts";
import { webhookEventCollection } from "./webhook.model.ts";

export class WebhookVerificationError extends Error {
    statusCode: number;

    constructor(statusCode: number, message: string) {
        super(message);
        this.statusCode = statusCode;
    }
}

async function recordIgnoredEvent(
    eventId: string,
    type: string,
    orderId?: import("mongodb").ObjectId,
) {
    try {
        await webhookEventCollection.insertOne({
            eventId,
            type,
            orderId,
            processedAt: new Date(),
        });
    } catch (error) {
        if (
            error instanceof MongoServerError &&
            error.code === 11000 &&
            Boolean(
                error.keyPattern?.eventId ||
                    String(error.message).includes("eventId"),
            )
        ) {
            return;
        }
        throw error;
    }
}

export async function handleStripeWebhook(
    rawBody: Buffer,
    signatureHeader: string | undefined,
) {
    if (!env.stripeWebhookSecret) {
        throw new WebhookVerificationError(
            500,
            "STRIPE_WEBHOOK_SECRET is not configured.",
        );
    }

    if (!signatureHeader) {
        throw new WebhookVerificationError(
            400,
            "Missing stripe-signature header.",
        );
    }

    const stripe = getStripe();
    let event: Stripe.Event;

    try {
        event = stripe.webhooks.constructEvent(
            rawBody,
            signatureHeader,
            env.stripeWebhookSecret,
        );
    } catch {
        throw new WebhookVerificationError(
            400,
            "Invalid Stripe webhook signature.",
        );
    }

    if (
        event.type === "checkout.session.completed" ||
        event.type === "checkout.session.async_payment_succeeded"
    ) {
        const session = event.data.object as Stripe.Checkout.Session;
        if (session.payment_status !== "paid") {
            return { received: true, ignored: true };
        }

        const checkoutId = session.metadata?.checkoutId;
        if (!checkoutId) {
            throw new WebhookVerificationError(
                400,
                "Missing checkoutId in Stripe session metadata.",
            );
        }

        const checkoutOrders = await orderCollection
            .find({ checkoutId })
            .sort({ _id: 1 })
            .toArray();

        if (checkoutOrders.length === 0) {
            throw new OrderServiceError(404, "Checkout orders not found.");
        }

        try {
            verifyStripeSessionForCheckout(session, checkoutOrders);
        } catch (error) {
            throw new WebhookVerificationError(
                400,
                error instanceof Error
                    ? error.message
                    : "Stripe session verification failed.",
            );
        }

        const result = await orderService.fulfillStripeCheckoutGroup(
            checkoutId,
            {
                evidence: buildSessionEvidence(session),
                webhookEvent: {
                    eventId: event.id,
                    type: event.type,
                },
            },
        );

        return {
            received: true,
            duplicate: Boolean(result.duplicate),
        };
    }

    if (event.type === "checkout.session.expired") {
        const session = event.data.object as Stripe.Checkout.Session;
        const checkoutId = session.metadata?.checkoutId;
        if (!checkoutId) {
            return { received: true, ignored: true };
        }

        const checkoutOrders = await orderCollection
            .find({ checkoutId })
            .sort({ _id: 1 })
            .toArray();

        if (checkoutOrders.length === 0) {
            return { received: true, ignored: true };
        }

        try {
            verifyStripeSessionForCheckout(session, checkoutOrders);
        } catch (error) {
            throw new WebhookVerificationError(
                400,
                error instanceof Error
                    ? error.message
                    : "Stripe session verification failed.",
            );
        }

        if (session.status !== "expired" || session.payment_status === "paid") {
            return { received: true, ignored: true };
        }

        const result = await orderService.releaseStripeReservations(
            checkoutId,
            buildSessionEvidence(session),
            {
                eventId: event.id,
                type: event.type,
            },
        );

        return {
            received: true,
            duplicate: Boolean(result.duplicate),
        };
    }

    if (event.type === "checkout.session.async_payment_failed") {
        const session = event.data.object as Stripe.Checkout.Session;
        const checkoutId = session.metadata?.checkoutId;
        if (!checkoutId) {
            return { received: true, ignored: true };
        }

        const checkoutOrders = await orderCollection
            .find({ checkoutId })
            .sort({ _id: 1 })
            .toArray();

        if (checkoutOrders.length === 0) {
            return { received: true, ignored: true };
        }

        try {
            verifyStripeSessionForCheckout(session, checkoutOrders);
        } catch (error) {
            throw new WebhookVerificationError(
                400,
                error instanceof Error
                    ? error.message
                    : "Stripe session verification failed.",
            );
        }

        const retrieved = await retrieveExistingCheckoutSession(
            session.id,
            checkoutOrders,
        );

        if (
            retrieved.status === "expired" &&
            retrieved.evidence.paymentStatus !== "paid"
        ) {
            const result = await orderService.releaseStripeReservations(
                checkoutId,
                retrieved.evidence,
                {
                    eventId: event.id,
                    type: event.type,
                },
            );
            return {
                received: true,
                duplicate: Boolean(result.duplicate),
            };
        }

        await recordIgnoredEvent(event.id, event.type, checkoutOrders[0]?._id);
        return { received: true, keptPayable: true };
    }

    return { received: true, ignored: true };
}
