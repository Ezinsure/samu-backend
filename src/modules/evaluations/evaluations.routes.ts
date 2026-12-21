import { Router } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import { requireRoles, requireWrite } from "../../middleware/rbac.js";
import { errors } from "../../lib/errors.js";
import {
  createEvaluationSchema,
  evaluationIdParamSchema,
  evaluationResultsQuerySchema,
  listEvaluationsQuerySchema,
  submitEvaluationSchema,
  updateEvaluationSchema,
} from "./evaluations.schemas.js";
import * as service from "./evaluations.service.js";

const MANAGERS = ["ADMIN", "OPERATIONS_MANAGER", "IREMBO_PARTNER"] as const;
const READERS = [
  "ADMIN",
  "OPERATIONS_MANAGER",
  "IREMBO_PARTNER",
  "MD_VIEWER",
] as const;

export const evaluationsRouter = Router();
evaluationsRouter.use(authenticate);

evaluationsRouter.get(
  "/overview",
  requireRoles(...READERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const data = await service.overview(req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

evaluationsRouter.get(
  "/me",
  requireRoles("AGENT"),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const data = await service.listForAgent(req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

evaluationsRouter.get(
  "/me/:id",
  requireRoles("AGENT"),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const { id } = evaluationIdParamSchema.parse(req.params);
      const data = await service.getForAgent(id, req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

evaluationsRouter.post(
  "/me/:id/submit",
  requireWrite,
  requireRoles("AGENT"),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const { id } = evaluationIdParamSchema.parse(req.params);
      const body = submitEvaluationSchema.parse(req.body);
      const data = await service.submitForAgent(id, body, req.user);
      res.status(201).json({ data });
    } catch (error) {
      next(error);
    }
  },
);

evaluationsRouter.get(
  "/",
  requireRoles(...READERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const query = listEvaluationsQuerySchema.parse(req.query);
      const result = await service.listCampaigns(query, req.user);
      res.json({ data: result.data, meta: result.meta });
    } catch (error) {
      next(error);
    }
  },
);

evaluationsRouter.post(
  "/",
  requireWrite,
  requireRoles(...MANAGERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = createEvaluationSchema.parse(req.body);
      const data = await service.createCampaign(body, req.user);
      res.status(201).json({ data });
    } catch (error) {
      next(error);
    }
  },
);

evaluationsRouter.get(
  "/:id/results.csv",
  requireRoles(...READERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const { id } = evaluationIdParamSchema.parse(req.params);
      const result = await service.exportResultsCsv(id, req.user);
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

evaluationsRouter.post(
  "/:id/duplicate",
  requireWrite,
  requireRoles(...MANAGERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const { id } = evaluationIdParamSchema.parse(req.params);
      const data = await service.duplicateCampaign(id, req.user);
      res.status(201).json({ data });
    } catch (error) {
      next(error);
    }
  },
);

evaluationsRouter.get(
  "/:id/results",
  requireRoles(...READERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const { id } = evaluationIdParamSchema.parse(req.params);
      const query = evaluationResultsQuerySchema.parse(req.query);
      const data = await service.getResults(id, req.user, query);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

evaluationsRouter.get(
  "/:id",
  requireRoles(...READERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const { id } = evaluationIdParamSchema.parse(req.params);
      const data = await service.getCampaign(id, req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

evaluationsRouter.patch(
  "/:id",
  requireWrite,
  requireRoles(...MANAGERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const { id } = evaluationIdParamSchema.parse(req.params);
      const body = updateEvaluationSchema.parse(req.body);
      const data = await service.updateCampaign(id, body, req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

evaluationsRouter.post(
  "/:id/publish",
  requireWrite,
  requireRoles(...MANAGERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const { id } = evaluationIdParamSchema.parse(req.params);
      const data = await service.publishCampaign(id, req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

evaluationsRouter.post(
  "/:id/close",
  requireWrite,
  requireRoles(...MANAGERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const { id } = evaluationIdParamSchema.parse(req.params);
      const data = await service.closeCampaign(id, req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

evaluationsRouter.post(
  "/:id/reopen",
  requireWrite,
  requireRoles(...MANAGERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const { id } = evaluationIdParamSchema.parse(req.params);
      const data = await service.reopenCampaign(id, req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);
