import { Router } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import { requireRoles, requireWrite } from "../../middleware/rbac.js";
import { errors } from "../../lib/errors.js";
import {
  createBroadcastSchema,
  listBroadcastsQuerySchema,
  previewBroadcastSchema,
} from "./broadcasts.schemas.js";
import * as service from "./broadcasts.service.js";

const HO_STAFF = ["ADMIN", "OPERATIONS_MANAGER"] as const;

export const broadcastsRouter = Router();
broadcastsRouter.use(authenticate);

broadcastsRouter.get(
  "/",
  requireRoles(...HO_STAFF),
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
  "/preview",
  requireRoles(...HO_STAFF),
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
  requireRoles(...HO_STAFF),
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
  "/:id",
  requireRoles(...HO_STAFF),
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
  requireRoles(...HO_STAFF),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const id = String(req.params.id);
      void service.processCampaign(id);
      const data = await service.getBroadcast(id, req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);
