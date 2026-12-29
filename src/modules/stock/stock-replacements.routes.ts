import { Router } from "express";
import rateLimit from "express-rate-limit";
import { errors } from "../../lib/errors.js";
import { authenticate } from "../../middleware/authenticate.js";
import { requireRoles, requireWrite } from "../../middleware/rbac.js";
import { lookupReplacement } from "./stock-replacement-lookup.js";
import {
  createReplacementSchema,
  idempotencyKeySchema,
  lookupReplacementQuerySchema,
} from "./stock-replacements.schemas.js";
import { createReplacement } from "./stock-replacements.service.js";

/** Mounted at `/stock/replacements`. */
export const stockReplacementsRouter = Router();

/** Operations Managers follow up on faulty devices but do not make swaps. */
export const canReplaceDevices = requireRoles(
  "ADMIN",
  "TERRITORY_COORDINATOR",
  "COMMUNITY_OPPORTUNITY_ASSOCIATE",
);

/**
 * Counted per person, not per IP: an office shares one address, and one person
 * can use several. Always placed after `authenticate`.
 */
function limitPerUser(limit: number, message: string) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.user?.id ?? "anonymous",
    message: { error: { code: "RATE_LIMITED", message, details: [] } },
  });
}

const lookupLimiter = limitPerUser(
  60,
  "Too many serial lookups. Try again in a few minutes.",
);
const swapLimiter = limitPerUser(
  30,
  "Too many replacements. Try again in a few minutes.",
);

function meta(req: { ip?: string; get: (h: string) => string | undefined }) {
  return { ip: req.ip, userAgent: req.get("user-agent") ?? undefined };
}

stockReplacementsRouter.use(authenticate);

/** GET /stock/replacements/lookup?serial= — what a swap would do. */
stockReplacementsRouter.get(
  "/lookup",
  canReplaceDevices,
  lookupLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const query = lookupReplacementQuerySchema.parse(req.query);
      const data = await lookupReplacement(query, req.user, meta(req));
      // Client details must not linger in a shared browser's cache.
      res.set("Cache-Control", "no-store").json({ data });
    } catch (error) {
      next(error);
    }
  },
);

/** POST /stock/replacements — optional header: Idempotency-Key. */
stockReplacementsRouter.post(
  "/",
  canReplaceDevices,
  requireWrite,
  swapLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = createReplacementSchema.parse(req.body);
      const idempotencyKey = idempotencyKeySchema.parse(
        req.get("Idempotency-Key"),
      );
      const { replacement, repeated } = await createReplacement(
        body,
        req.user,
        { idempotencyKey, meta: meta(req) },
      );
      res.status(repeated ? 200 : 201).json({ data: replacement });
    } catch (error) {
      next(error);
    }
  },
);
