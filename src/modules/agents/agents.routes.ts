import { Router } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import { requireRoles, requireWrite } from "../../middleware/rbac.js";
import {
  assignTc,
  bulkCreatePortalAccounts,
  create,
  createPortalAccount,
  exportCsv,
  exportPerformanceReport,
  getById,
  getFilters,
  getPerformance,
  list,
  performanceReport,
  pipeline,
  review,
  update,
} from "./agents.controller.js";

const AGENT_READERS = [
  "ADMIN",
  "OPERATIONS_MANAGER",
  "MD_VIEWER",
  "TERRITORY_COORDINATOR",
  "COMMUNITY_OPPORTUNITY_ASSOCIATE",
  "IREMBO_PARTNER",
] as const;

const PERFORMANCE_READERS = [
  "ADMIN",
  "OPERATIONS_MANAGER",
  "MD_VIEWER",
  "TERRITORY_COORDINATOR",
  "IREMBO_PARTNER",
] as const;

const AGENT_EXPORTERS = [
  "ADMIN",
  "OPERATIONS_MANAGER",
  "IREMBO_PARTNER",
] as const;

const AGENT_WRITERS = [
  "ADMIN",
  "TERRITORY_COORDINATOR",
  "COMMUNITY_OPPORTUNITY_ASSOCIATE",
] as const;

const PIPELINE_ROLES = ["ADMIN", "OPERATIONS_MANAGER", "TERRITORY_COORDINATOR"] as const;

export const agentsRouter = Router();

agentsRouter.use(authenticate);

agentsRouter.get("/filters", requireRoles(...AGENT_READERS), getFilters);
agentsRouter.get(
  "/export.csv",
  requireRoles(...AGENT_EXPORTERS),
  exportCsv,
);
agentsRouter.get("/", requireRoles(...AGENT_READERS), list);
agentsRouter.get(
  "/performance-report",
  requireRoles(...PERFORMANCE_READERS),
  performanceReport,
);
agentsRouter.get(
  "/performance-report.csv",
  requireRoles(...PERFORMANCE_READERS),
  exportPerformanceReport,
);
agentsRouter.post(
  "/portal-accounts/bulk",
  requireWrite,
  requireRoles("ADMIN", "OPERATIONS_MANAGER"),
  bulkCreatePortalAccounts,
);

agentsRouter.get("/:id", requireRoles(...AGENT_READERS), getById);
agentsRouter.get(
  "/:id/performance",
  requireRoles(...PERFORMANCE_READERS),
  getPerformance,
);

agentsRouter.post("/", requireWrite, requireRoles(...AGENT_WRITERS), create);
agentsRouter.patch("/:id", requireWrite, requireRoles("ADMIN", "TERRITORY_COORDINATOR"), update);
agentsRouter.post(
  "/:id/pipeline",
  requireWrite,
  requireRoles(...PIPELINE_ROLES),
  pipeline,
);
agentsRouter.post(
  "/:id/review",
  requireWrite,
  requireRoles("ADMIN", "TERRITORY_COORDINATOR", "COMMUNITY_OPPORTUNITY_ASSOCIATE"),
  review,
);
agentsRouter.post("/:id/assign-tc", requireWrite, requireRoles("ADMIN"), assignTc);
agentsRouter.post(
  "/:id/portal-account",
  requireWrite,
  requireRoles("ADMIN", "OPERATIONS_MANAGER"),
  createPortalAccount,
);
