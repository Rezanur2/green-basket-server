import { Router } from "express";
import { requireAuth, requireRole } from "../../middleware/auth.ts";
import { AiController } from "./ai.controller.ts";

export const aiRouter = Router();

aiRouter.post(
    "/assistant",
    requireAuth,
    requireRole("CUSTOMER"),
    AiController.askAssistant,
);
