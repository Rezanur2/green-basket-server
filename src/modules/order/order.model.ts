
import type { ObjectId } from "mongodb";
import { db } from "../../config/db.ts";
import type {
    Currency,
    PaymentProvider,
} from "../payment/payment.model.ts";

export type OrderStatus =
    | "PENDING"
    | "CONFIRMED"
    | "PROCESSING"
    | "READY_FOR_DELIVERY"
    | "OUT_FOR_DELIVERY"
    | "DELIVERED"
    | "CANCELLED";

export type OrderPaymentStatus =
    | "UNPAID"
    | "PAID"
    | "FAILED"
    | "CANCELLED"
    | "REFUND_PENDING"
    | "REFUNDED"
    | "REFUND_FAILED";

export type StockState =
    | "RESERVED"
    | "DEDUCTED"
    | "FINALIZED"
    | "RESTORED";

export type StripeCreationState =
    | "CREATING"
    | "CREATED"
    | "FAILED"
    | "RECOVERY_REQUIRED";

export interface DeliveryAddress {
    name: string;
    phone: string;
    address: string;
}

export interface OrderItemSnapshot {
    productId: ObjectId;
    name: string;
    imageUrl: string;
    unit: string;
    qty: number;
    unitPriceMinor: number;
    discountPriceMinor: number | null;
    lineTotalMinor: number;
    cartItemAddedAt: Date;
}

export interface OrderRecord {
    _id: ObjectId;
    checkoutId: string;
    orderNumber: string;
    idempotencyKey: string;
    customerId: ObjectId;
    storeId: ObjectId;
    storeName: string;
    items: OrderItemSnapshot[];
    delivery: DeliveryAddress;
    subtotalMinor: number;
    discountMinor: number;
    deliveryFeeMinor: number;
    totalMinor: number;
    currency: Currency;
    paymentMethod: PaymentProvider;
    paymentStatus: OrderPaymentStatus;
    orderStatus: OrderStatus;
    stockState: StockState;
    reservationExpiresAt?: Date | null;
    stripeSessionId?: string | null;
    stripeCreationState?: StripeCreationState | null;
    createdAt: Date;
    updatedAt: Date;
}

export interface CreateOrderInput {
    delivery: DeliveryAddress;
    paymentMethod: PaymentProvider;
    expectedTotalMinor: number;
    idempotencyKey: string;
}

export const orderCollection =
    db.collection<Omit<OrderRecord, "_id">>("orders");
