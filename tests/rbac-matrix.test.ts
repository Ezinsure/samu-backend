import type { Router } from "express";
import { describe, expect, it } from "vitest";
import type { RoleGuard } from "../src/middleware/rbac.js";
import { agentsRouter } from "../src/modules/agents/agents.routes.js";
import { broadcastsRouter } from "../src/modules/broadcasts/broadcasts.routes.js";
import { evaluationsRouter } from "../src/modules/evaluations/evaluations.routes.js";
import { formTemplatesRouter } from "../src/modules/form-templates/form-templates.routes.js";
import { locationMovesRouter } from "../src/modules/location-moves/location-moves.routes.js";
import { stockReplacementsRouter } from "../src/modules/stock/stock-replacements.routes.js";
import { trainingRouter } from "../src/modules/training/training.routes.js";
import { visitsRouter } from "../src/modules/visits/visits.routes.js";

/**
 * RBAC matrix guard.
 *
 * Reads the roles declared by `requireRoles(...)` on every route of the
 * partner-facing modules and pins down exactly what each role may reach.
 * Adding or widening a route changes these lists on purpose, so access
 * changes are always a reviewed, visible decision.
 */

type Entry = { method: string; path: string; roles: readonly string[] | "ANY" };

function routesOf(prefix: string, router: Router): Entry[] {
  const entries: Entry[] = [];
  for (const layer of (router as unknown as { stack: any[] }).stack) {
    if (!layer.route) continue;
    const guards = layer.route.stack
      .map((l: { handle: RoleGuard }) => l.handle.allowedRoles)
      .filter(Boolean) as Array<readonly string[]>;
    // Several guards on one route must all pass, so intersect them.
    const roles =
      guards.length === 0
        ? ("ANY" as const)
        : guards.reduce((acc, g) => acc.filter((r) => g.includes(r)));
    for (const method of Object.keys(layer.route.methods)) {
      entries.push({
        method: method.toUpperCase(),
        path: `${prefix}${layer.route.path === "/" ? "" : layer.route.path}`,
        roles,
      });
    }
  }
  return entries;
}

const ALL: Entry[] = [
  ...routesOf("/agents", agentsRouter),
  ...routesOf("/visits", visitsRouter),
  ...routesOf("/training", trainingRouter),
  ...routesOf("/evaluations", evaluationsRouter),
  ...routesOf("/form-templates", formTemplatesRouter),
  ...routesOf("/location-moves", locationMovesRouter),
  ...routesOf("/broadcasts", broadcastsRouter),
  ...routesOf("/stock/replacements", stockReplacementsRouter),
];

function reachable(role: string): string[] {
  return ALL.filter((e) => e.roles === "ANY" || e.roles.includes(role))
    .map((e) => `${e.method} ${e.path}`)
    .sort();
}

describe("RBAC matrix", () => {
  it("every guarded module route declares explicit roles", () => {
    const open = ALL.filter((e) => e.roles === "ANY").map(
      (e) => `${e.method} ${e.path}`,
    );
    expect(open).toEqual([]);
  });

  it("IREMBO_PARTNER can reach only the partner surface", () => {
    expect(reachable("IREMBO_PARTNER")).toMatchInlineSnapshot(`
      [
        "GET /agents",
        "GET /agents/:id",
        "GET /agents/:id/performance",
        "GET /agents/export.csv",
        "GET /agents/filters",
        "GET /agents/performance-report",
        "GET /agents/performance-report.csv",
        "GET /broadcasts",
        "GET /broadcasts/:id",
        "GET /broadcasts/:id/deliveries",
        "GET /broadcasts/:id/deliveries.csv",
        "GET /broadcasts/meta",
        "GET /broadcasts/users",
        "GET /evaluations",
        "GET /evaluations/:id",
        "GET /evaluations/:id/results",
        "GET /evaluations/:id/results.csv",
        "GET /evaluations/overview",
        "GET /form-templates",
        "GET /form-templates/:id",
        "GET /form-templates/published/:purpose",
        "GET /location-moves",
        "GET /location-moves/:id",
        "GET /location-moves/report",
        "GET /location-moves/report.csv",
        "GET /training/attendance/gaps",
        "GET /training/sessions",
        "GET /training/sessions/:id",
        "GET /training/sessions/:id/attendance.csv",
        "GET /visits",
        "GET /visits/:id",
        "GET /visits/filters",
        "PATCH /evaluations/:id",
        "PATCH /form-templates/:id",
        "POST /broadcasts",
        "POST /broadcasts/:id/process",
        "POST /broadcasts/attachments",
        "POST /broadcasts/preview",
        "POST /broadcasts/resolve-audience",
        "POST /evaluations",
        "POST /evaluations/:id/close",
        "POST /evaluations/:id/duplicate",
        "POST /evaluations/:id/publish",
        "POST /evaluations/:id/reopen",
        "POST /form-templates",
        "POST /form-templates/:id/archive",
        "POST /form-templates/:id/publish",
        "POST /form-templates/responses",
      ]
    `);
  });

  it("read-only roles never reach training management routes", () => {
    for (const role of ["IREMBO_PARTNER", "OPERATIONS_MANAGER", "MD_VIEWER"]) {
      const writes = reachable(role).filter(
        (r) => r.includes("/training") && !r.startsWith("GET "),
      );
      expect(writes, role).toEqual([]);
    }
  });

  it("AGENT can reach only self-service routes", () => {
    expect(reachable("AGENT")).toMatchInlineSnapshot(`
      [
        "GET /evaluations/me",
        "GET /evaluations/me/:id",
        "GET /location-moves",
        "GET /location-moves/:id",
        "GET /location-moves/me",
        "GET /training/me/attendance",
        "GET /training/me/attendance-summary",
        "GET /training/sessions/by-token/:token",
        "GET /visits/mine",
        "POST /evaluations/me/:id/submit",
        "POST /location-moves",
        "POST /location-moves/:id/cancel",
        "POST /training/attendance/check-in",
        "POST /visits/:id/confirm",
      ]
    `);
  });

  it("TERRITORY_COORDINATOR cannot manage evaluations or form templates", () => {
    const tc = reachable("TERRITORY_COORDINATOR");
    const forbidden = tc.filter(
      (r) =>
        /^(POST|PATCH|PUT|DELETE) \/(evaluations|form-templates)/.test(r) &&
        // TCs legitimately submit answers to the published visit form.
        r !== "POST /form-templates/responses",
    );
    expect(forbidden).toEqual([]);
  });

  it("only Admin/Ops can create portal accounts, in bulk or singly", () => {
    const creators = (path: string) =>
      ALL.find((e) => e.method === "POST" && e.path === path)?.roles;
    expect(creators("/agents/portal-accounts/bulk")).toEqual([
      "ADMIN",
      "OPERATIONS_MANAGER",
    ]);
    expect(creators("/agents/:id/portal-account")).toEqual([
      "ADMIN",
      "OPERATIONS_MANAGER",
    ]);
  });

  it("agent performance is hidden from agents and recruiters", () => {
    const route = "GET /agents/:id/performance";
    expect(reachable("AGENT")).not.toContain(route);
    expect(reachable("COMMUNITY_OPPORTUNITY_ASSOCIATE")).not.toContain(route);
    expect(reachable("IREMBO_PARTNER")).toContain(route);
    expect(reachable("TERRITORY_COORDINATOR")).toContain(route);
  });

  it("only Admins, TCs and COAs can look up and replace client devices", () => {
    const routes = ALL.filter((e) => e.path.startsWith("/stock/replacements"));
    expect(routes).toHaveLength(2);
    for (const route of routes) {
      expect(route.roles, route.path).toEqual([
        "ADMIN",
        "TERRITORY_COORDINATOR",
        "COMMUNITY_OPPORTUNITY_ASSOCIATE",
      ]);
    }
  });

  it("MD_VIEWER is read-only", () => {
    const writes = reachable("MD_VIEWER").filter((r) => !r.startsWith("GET "));
    expect(writes).toEqual([]);
  });
});
