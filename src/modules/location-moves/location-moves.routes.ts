import { Router } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import { requireRoles, requireWrite } from "../../middleware/rbac.js";
import { errors } from "../../lib/errors.js";
import {
  createLocationMoveSchema,
  decideLocationMoveSchema,
  listLocationMovesQuerySchema,
  locationMoveIdParamSchema,
} from "./location-moves.schemas.js";
import * as service from "./location-moves.service.js";

const REQUESTERS = [
  "AGENT",
  "ADMIN",
  "OPERATIONS_MANAGER",
  "TERRITORY_COORDINATOR",
] as const;

const READERS = [
  "AGENT",
  "ADMIN",
  "OPERATIONS_MANAGER",
  "TERRITORY_COORDINATOR",
  "IREMBO_PARTNER",
  "MD_VIEWER",
] as const;

const DECIDERS = ["ADMIN", "OPERATIONS_MANAGER", "TERRITORY_COORDINATOR"] as const;

const REPORTERS = [
  "ADMIN",
  "OPERATIONS_MANAGER",
  "IREMBO_PARTNER",
  "MD_VIEWER",
] as const;

export const locationMovesRouter = Router();
locationMovesRouter.use(authenticate);

locationMovesRouter.get(
  "/me",
  requireRoles("AGENT"),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const data = await service.getMyLocation(req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

locationMovesRouter.get(
  "/report",
  requireRoles(...REPORTERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const query = listLocationMovesQuerySchema.parse(req.query);
      const data = await service.movementReport(query, req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

locationMovesRouter.get(
  "/report.csv",
  requireRoles(...REPORTERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const query = listLocationMovesQuerySchema.parse(req.query);
      const result = await service.exportReportCsv(query, req.user);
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

locationMovesRouter.get(
  "/",
  requireRoles(...READERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const query = listLocationMovesQuerySchema.parse(req.query);
      const data = await service.listRequests(query, req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

locationMovesRouter.post(
  "/",
  requireWrite,
  requireRoles(...REQUESTERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = createLocationMoveSchema.parse(req.body);
      const data = await service.createRequest(body, req.user);
      res.status(201).json({ data });
    } catch (error) {
      next(error);
    }
  },
);

locationMovesRouter.get(
  "/:id",
  requireRoles(...READERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const { id } = locationMoveIdParamSchema.parse(req.params);
      const data = await service.getRequest(id, req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

locationMovesRouter.post(
  "/:id/decide",
  requireWrite,
  requireRoles(...DECIDERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const { id } = locationMoveIdParamSchema.parse(req.params);
      const body = decideLocationMoveSchema.parse(req.body);
      const data = await service.decideRequest(id, body, req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

locationMovesRouter.post(
  "/:id/cancel",
  requireWrite,
  requireRoles(...REQUESTERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const { id } = locationMoveIdParamSchema.parse(req.params);
      const data = await service.cancelRequest(id, req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);
