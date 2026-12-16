import { Router } from "express";
import { z } from "zod";
import { authenticate } from "../../middleware/authenticate.js";
import { requireRoles, requireWrite } from "../../middleware/rbac.js";
import { errors } from "../../lib/errors.js";
import * as service from "./training.service.js";

export const trainingRouter = Router();
trainingRouter.use(authenticate);

trainingRouter.post(
  "/sessions",
  requireWrite,
  requireRoles("ADMIN", "TERRITORY_COORDINATOR"),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = service.createSessionSchema.parse(req.body);
      const data = await service.createSession(body, req.user);
      res.status(201).json({ data });
    } catch (error) {
      next(error);
    }
  },
);

trainingRouter.get(
  "/sessions",
  requireRoles("ADMIN", "TERRITORY_COORDINATOR", "OPERATIONS_MANAGER"),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const data = await service.listSessions(req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

trainingRouter.get(
  "/sessions/by-token/:token",
  requireRoles(
    "ADMIN",
    "TERRITORY_COORDINATOR",
    "OPERATIONS_MANAGER",
    "AGENT",
  ),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const data = await service.getSessionByToken(
        String(req.params.token),
        req.user,
      );
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

trainingRouter.post(
  "/sessions/:id/rotate-token",
  requireWrite,
  requireRoles("ADMIN", "TERRITORY_COORDINATOR"),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const data = await service.rotateAttendanceToken(
        String(req.params.id),
        req.user,
      );
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

trainingRouter.patch(
  "/sessions/:id/open",
  requireWrite,
  requireRoles("ADMIN", "TERRITORY_COORDINATOR"),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = z.object({ open: z.boolean() }).parse(req.body);
      const data = await service.setAttendanceOpen(
        String(req.params.id),
        body.open,
        req.user,
      );
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

trainingRouter.post(
  "/attendance/check-in",
  requireWrite,
  requireRoles("AGENT"),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = z.object({ token: z.string().min(8).max(200) }).parse(req.body);
      const data = await service.checkInWithToken(body.token, req.user);
      res.status(201).json({ data });
    } catch (error) {
      next(error);
    }
  },
);

trainingRouter.get(
  "/me/attendance",
  requireRoles("AGENT"),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const data = await service.listMyAttendance(req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

trainingRouter.post(
  "/attendance/upload",
  requireWrite,
  requireRoles("ADMIN"),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = service.attendanceUploadSchema.parse(req.body);
      const data = await service.uploadAttendance(body, req.user);
      res.status(201).json({ data });
    } catch (error) {
      next(error);
    }
  },
);

trainingRouter.get(
  "/attendance/gaps",
  requireRoles("ADMIN", "TERRITORY_COORDINATOR"),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const sessionId =
        typeof req.query.sessionId === "string" ? req.query.sessionId : undefined;
      const data = await service.attendanceGaps(req.user, sessionId);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

trainingRouter.patch(
  "/attendance/:id/follow-up",
  requireWrite,
  requireRoles("ADMIN", "TERRITORY_COORDINATOR"),
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = z.object({ note: z.string().trim().max(2000) }).parse(req.body);
      const data = await service.setFollowUpNote(
        String(req.params.id),
        body.note,
        req.user,
      );
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);
