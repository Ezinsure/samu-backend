import type { RequestHandler } from "express";
import { errors } from "../../lib/errors.js";
import {
  agentExportQuerySchema,
  agentIdParamSchema,
  agentInputSchema,
  agentListQuerySchema,
  assignTcSchema,
  bulkPortalAccountSchema,
  performanceReportQuerySchema,
  pipelineActionSchema,
  reviewActionSchema,
} from "./agents.schemas.js";
import * as agentsService from "./agents.service.js";

export const getFilters: RequestHandler = async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const data = await agentsService.getFilterOptions(req.user);
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ data });
  } catch (error) {
    next(error);
  }
};

export const list: RequestHandler = async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const query = agentListQuerySchema.parse(req.query);
    const result = await agentsService.listAgents(query, req.user);
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ data: result.data, meta: result.meta });
  } catch (error) {
    next(error);
  }
};

export const exportCsv: RequestHandler = async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const query = agentExportQuerySchema.parse(req.query);
    const result = await agentsService.exportAgentsCsv(query, req.user);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${result.filename}"`,
    );
    if (result.truncated) {
      res.setHeader("X-Export-Truncated", "true");
    }
    res.send(result.csv);
  } catch (error) {
    next(error);
  }
};

export const getById: RequestHandler = async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const { id } = agentIdParamSchema.parse(req.params);
    const detail = await agentsService.getAgentDetail(id, req.user);
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ data: detail });
  } catch (error) {
    next(error);
  }
};

export const create: RequestHandler = async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const body = agentInputSchema.parse(req.body);
    const result = await agentsService.createAgent(body, req.user, {
      ip: req.ip,
      userAgent: req.get("user-agent") ?? undefined,
    });
    res.status(201).json({
      data: {
        agent: result.agent,
        ...(result.portal ? { portal: result.portal } : {}),
      },
    });
  } catch (error) {
    next(error);
  }
};

export const update: RequestHandler = async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const { id } = agentIdParamSchema.parse(req.params);
    const body = agentInputSchema.parse(req.body);
    const agent = await agentsService.updateAgent(id, body, req.user);
    res.json({ data: { agent } });
  } catch (error) {
    next(error);
  }
};

export const pipeline: RequestHandler = async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const { id } = agentIdParamSchema.parse(req.params);
    const body = pipelineActionSchema.parse(req.body);
    const agent = await agentsService.applyPipelineAction(id, body, req.user);
    res.json({ data: { agent } });
  } catch (error) {
    next(error);
  }
};

export const review: RequestHandler = async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const { id } = agentIdParamSchema.parse(req.params);
    const body = reviewActionSchema.parse(req.body);
    const agent = await agentsService.reviewAgent(id, body.action, req.user);
    res.json({ data: { agent } });
  } catch (error) {
    next(error);
  }
};

export const assignTc: RequestHandler = async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const { id } = agentIdParamSchema.parse(req.params);
    const body = assignTcSchema.parse(req.body);
    const agent = await agentsService.assignTerritoryCoordinator(
      id,
      body.tcUserId,
      req.user,
    );
    res.json({ data: { agent } });
  } catch (error) {
    next(error);
  }
};

/** GET /api/v1/agents/performance-report — network KPIs + per-agent table. */
export const performanceReport: RequestHandler = async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const query = performanceReportQuerySchema.parse(req.query);
    const result = await agentsService.getPerformanceReport(query, req.user);
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ data: result });
  } catch (error) {
    next(error);
  }
};

/** GET /api/v1/agents/performance-report.csv */
export const exportPerformanceReport: RequestHandler = async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const query = performanceReportQuerySchema.parse(req.query);
    const result = await agentsService.exportPerformanceReportCsv(
      query,
      req.user,
    );
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${result.filename}"`,
    );
    if (result.truncated) {
      res.setHeader("X-Export-Truncated", "true");
    }
    res.send(result.csv);
  } catch (error) {
    next(error);
  }
};

/** GET /api/v1/agents/:id/performance — visits, training and evaluation snapshot. */
export const getPerformance: RequestHandler = async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const { id } = agentIdParamSchema.parse(req.params);
    const data = await agentsService.getAgentPerformance(id, req.user);
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ data });
  } catch (error) {
    next(error);
  }
};

/** POST /api/v1/agents/portal-accounts/bulk — create several portal logins. */
export const bulkCreatePortalAccounts: RequestHandler = async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const body = bulkPortalAccountSchema.parse(req.body);
    const data = await agentsService.bulkCreatePortalAccounts(
      body.agentIds,
      req.user,
      { ip: req.ip, userAgent: req.get("user-agent") ?? undefined },
    );
    res.status(200).json({ data });
  } catch (error) {
    next(error);
  }
};

/** POST /api/v1/agents/:id/portal-account — create AGENT login + invite email. */
export const createPortalAccount: RequestHandler = async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const { id } = agentIdParamSchema.parse(req.params);
    const result = await agentsService.createPortalAccount(id, req.user, {
      ip: req.ip,
      userAgent: req.get("user-agent") ?? undefined,
    });
    res.status(201).json({ data: result });
  } catch (error) {
    next(error);
  }
};
