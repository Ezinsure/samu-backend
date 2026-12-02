import { Router } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import { requireWrite } from "../../middleware/rbac.js";
import { errors } from "../../lib/errors.js";
import {
  createStaffFeedbackSchema,
  listStaffFeedbackQuerySchema,
  updateStaffFeedbackStatusSchema,
} from "./staff-feedback.schemas.js";
import * as service from "./staff-feedback.service.js";

export const staffFeedbackRouter = Router();

staffFeedbackRouter.use(authenticate);

staffFeedbackRouter.get("/", async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const query = listStaffFeedbackQuerySchema.parse(req.query);
    const result = await service.listStaffFeedback(query, req.user);
    res.json({ data: result.data, meta: result.meta });
  } catch (error) {
    next(error);
  }
});

staffFeedbackRouter.post("/", requireWrite, async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const body = createStaffFeedbackSchema.parse(req.body);
    const data = await service.createStaffFeedback(body, req.user);
    res.status(201).json({ data });
  } catch (error) {
    next(error);
  }
});

staffFeedbackRouter.patch("/:id/status", requireWrite, async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const body = updateStaffFeedbackStatusSchema.parse(req.body);
    const data = await service.updateStaffFeedbackStatus(
      String(req.params.id),
      body,
      req.user,
    );
    res.json({ data });
  } catch (error) {
    next(error);
  }
});
