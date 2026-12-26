import type { ObjectId } from "mongodb";
import { db } from "../../config/db.ts";

export interface WebhookEvent {
    _id?: ObjectId;
    eventId: string;
    type: string;
    orderId?: ObjectId;
    processedAt: Date;
}

export const webhookEventCollection =
    db.collection<WebhookEvent>("webhookEvents");
