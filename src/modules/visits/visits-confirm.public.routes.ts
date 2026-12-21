import { Router } from "express";
import rateLimit from "express-rate-limit";
import {
  visitAgentConfirmSchema,
  visitConfirmTokenParamSchema,
} from "./visits.schemas.js";
import * as visitsService from "./visits.service.js";

const confirmLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * Public visit confirm/dispute via signed email token.
 * Mounted under /api/v1/public/visit-confirm — no authentication.
 */
export const visitConfirmPublicRouter = Router();

visitConfirmPublicRouter.get(
  "/:token",
  confirmLimiter,
  async (req, res, next) => {
    try {
      const { token } = visitConfirmTokenParamSchema.parse(req.params);
      const data = await visitsService.previewVisitConfirmLink(token);
      res.setHeader("Cache-Control", "private, no-store");
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

visitConfirmPublicRouter.post(
  "/:token",
  confirmLimiter,
  async (req, res, next) => {
    try {
      const { token } = visitConfirmTokenParamSchema.parse(req.params);
      const body = visitAgentConfirmSchema.parse(req.body);
      const data = await visitsService.respondViaVisitConfirmLink(token, body);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);
