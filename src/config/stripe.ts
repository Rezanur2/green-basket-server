import Stripe from "stripe";
import { env } from "./env.ts";

export function getStripe() {
    if (!env.stripeSecretKey) {
        throw new Error("STRIPE_SECRET_KEY is required");
    }

    return new Stripe(env.stripeSecretKey);
}