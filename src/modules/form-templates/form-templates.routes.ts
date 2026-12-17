import { Router } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import { requireRoles, requireWrite } from "../../middleware/rbac.js";
import { errors } from "../../lib/errors.js";
import {
  createFormTemplateSchema,
  formTemplateIdParamSchema,
  formTemplatePurposeSchema,
  listFormTemplatesQuerySchema,
  submitFormResponseSchema,
  updateFormTemplateDraftSchema,
} from "./form-templates.schemas.js";
import * as service from "./form-templates.service.js";

const MANAGERS = ["ADMIN", "OPERATIONS_MANAGER", "IREMBO_PARTNER"] as const;
const READERS = [
  "ADMIN",
  "OPERATIONS_MANAGER",
  "IREMBO_PARTNER",
  "TERRITORY_COORDINATOR",
  "MD_VIEWER",
] as const;
const RESPONDERS = [
  "ADMIN",
  "OPERATIONS_MANAGER",
  "IREMBO_PARTNER",
  "TERRITORY_COORDINATOR",
  "COMMUNITY_OPPORTUNITY_ASSOCIATE",
] as const;

export const formTemplatesRouter = Router();

formTemplatesRouter.use(authenticate);

formTemplatesRouter.get(
  "/",
  requireRoles(...READERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const query = listFormTemplatesQuerySchema.parse(req.query);
      const data = await service.listTemplates(query, req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

formTemplatesRouter.get(
  "/published/:purpose",
  requireRoles(...READERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const purpose = formTemplatePurposeSchema.parse(req.params.purpose);
      const data = await service.getPublishedByPurpose(purpose, req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

formTemplatesRouter.get(
  "/:id",
  requireRoles(...READERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const { id } = formTemplateIdParamSchema.parse(req.params);
      const data = await service.getTemplate(id, req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

formTemplatesRouter.post(
  "/",
  requireWrite,
  requireRoles(...MANAGERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = createFormTemplateSchema.parse(req.body);
      const data = await service.createTemplate(body, req.user);
      res.status(201).json({ data });
    } catch (error) {
      next(error);
    }
  },
);

formTemplatesRouter.patch(
  "/:id",
  requireWrite,
  requireRoles(...MANAGERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const { id } = formTemplateIdParamSchema.parse(req.params);
      const body = updateFormTemplateDraftSchema.parse(req.body);
      const data = await service.updateDraft(id, body, req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

formTemplatesRouter.post(
  "/:id/publish",
  requireWrite,
  requireRoles(...MANAGERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const { id } = formTemplateIdParamSchema.parse(req.params);
      const data = await service.publishTemplate(id, req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

formTemplatesRouter.post(
  "/:id/archive",
  requireWrite,
  requireRoles(...MANAGERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const { id } = formTemplateIdParamSchema.parse(req.params);
      const data = await service.archiveTemplate(id, req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

formTemplatesRouter.post(
  "/responses",
  requireWrite,
  requireRoles(...RESPONDERS),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = submitFormResponseSchema.parse(req.body);
      const data = await service.submitResponse(body, req.user);
      res.status(201).json({ data });
    } catch (error) {
      next(error);
    }
  },
);
