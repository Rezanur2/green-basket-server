import type { ObjectId } from "mongodb";
import { db } from "../../config/db.ts";

export type PaymentProvider = "STRIPE" | "COD";

export type PaymentType = "CHARGE" | "REFUND";

export type PaymentStatus =
    | "PENDING"
    | "PAID"
    | "FAILED"
    | "CANCELLED"
    | "REFUND_PENDING"
    | "REFUNDED"
    | "REFUND_FAILED";

export type Currency = "BDT";

export interface Payment {
    _id?: ObjectId;
    orderId: ObjectId;
    checkoutId: string;
    orderNumber: string;
    customerId: ObjectId;
    storeId: ObjectId;
    provider: PaymentProvider;
    type: PaymentType;
    status: PaymentStatus;
    amountMinor: number;
    currency: Currency;
    transactionId?: string | null;
    refundAttempt?: number;
    refundAttemptStartedAt?: Date;
    failureReason?: string;
    recordedAt: Date;
    updatedAt: Date;
}

export const paymentCollection = db.collection<Payment>("payments");
