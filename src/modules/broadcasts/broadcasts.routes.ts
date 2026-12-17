import { Router } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import { requireRoles, requireWrite } from "../../middleware/rbac.js";
import { errors } from "../../lib/errors.js";
import {
  createBroadcastSchema,
  listBroadcastsQuerySchema,
  listDeliveriesQuerySchema,
  previewBroadcastSchema,
  resolveAudienceSchema,
} from "./broadcasts.schemas.js";
import * as service from "./broadcasts.service.js";

const BROADCAST_ROLES = [
  "ADMIN",
  "OPERATIONS_MANAGER",
  "IREMBO_PARTNER",
] as const;

export const broadcastsRouter = Router();
broadcastsRouter.use(authenticate);

broadcastsRouter.get(
  "/meta",
  requireRoles(...BROADCAST_ROLES),
  async (_req, res, next) => {
    try {
      res.json({ data: service.getBroadcastMeta() });
    } catch (error) {
      next(error);
    }
  },
);

broadcastsRouter.get(
  "/users",
  requireRoles(...BROADCAST_ROLES),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const data = await service.listSelectableUsers(req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

broadcastsRouter.get(
  "/",
  requireRoles(...BROADCAST_ROLES),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const query = listBroadcastsQuerySchema.parse(req.query);
      const result = await service.listBroadcasts(query, req.user);
      res.json({ data: result.data, meta: result.meta });
    } catch (error) {
      next(error);
    }
  },
);

broadcastsRouter.post(
  "/resolve-audience",
  requireRoles(...BROADCAST_ROLES),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = resolveAudienceSchema.parse(req.body);
      const data = await service.resolveAudience(body, req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

broadcastsRouter.post(
  "/preview",
  requireRoles(...BROADCAST_ROLES),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = previewBroadcastSchema.parse(req.body);
      const data = await service.previewBroadcast(body, req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

broadcastsRouter.post(
  "/",
  requireWrite,
  requireRoles(...BROADCAST_ROLES),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = createBroadcastSchema.parse(req.body);
      const data = await service.createBroadcast(body, req.user);
      res.status(201).json({ data });
    } catch (error) {
      next(error);
    }
  },
);

broadcastsRouter.get(
  "/:id/deliveries",
  requireRoles(...BROADCAST_ROLES),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const query = listDeliveriesQuerySchema.parse(req.query);
      const result = await service.listDeliveries(
        String(req.params.id),
        query,
        req.user,
      );
      res.json({ data: result.data, meta: result.meta });
    } catch (error) {
      next(error);
    }
  },
);

broadcastsRouter.get(
  "/:id/deliveries.csv",
  requireRoles(...BROADCAST_ROLES),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const result = await service.exportDeliveriesCsv(
        String(req.params.id),
        req.user,
      );
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${result.filename}"`,
      );
      res.send(result.csv);
    } catch (error) {
      next(error);
    }
  },
);

broadcastsRouter.get(
  "/:id",
  requireRoles(...BROADCAST_ROLES),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const data = await service.getBroadcast(String(req.params.id), req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

broadcastsRouter.post(
  "/:id/process",
  requireWrite,
  requireRoles(...BROADCAST_ROLES),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const id = String(req.params.id);
      // Ownership/visibility check before kicking off send.
      const data = await service.getBroadcast(id, req.user);
      void service.processCampaign(id);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);
