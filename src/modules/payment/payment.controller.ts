import type { NextFunction, Request, Response } from "express";
import paymentService from "./payment.service.ts";

const getAllPayments = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const payments = await paymentService.loadAllPayments();
        res.status(200).json({
            success: true,
            data: payments,
        });
    } catch (error) {
        next(error);
    }
}

export default {
    getAllPayments
}