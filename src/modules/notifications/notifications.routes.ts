import { Router } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import { requireWrite } from "../../middleware/rbac.js";
import { errors } from "../../lib/errors.js";
import { listNotificationsQuerySchema } from "./notifications.schemas.js";
import * as service from "./notifications.service.js";

export const notificationsRouter = Router();
notificationsRouter.use(authenticate);

notificationsRouter.get("/", async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const query = listNotificationsQuerySchema.parse(req.query);
    const result = await service.listNotifications(query, req.user);
    res.json({ data: result.data, meta: result.meta });
  } catch (error) {
    next(error);
  }
});

notificationsRouter.get("/unread-count", async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const data = await service.getUnreadCount(req.user);
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

notificationsRouter.post("/read-all", requireWrite, async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const data = await service.markAllRead(req.user);
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

notificationsRouter.post("/:id/read", requireWrite, async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const data = await service.markRead(String(req.params.id), req.user);
    res.json({ data });
  } catch (error) {
    next(error);
  }
});
