import type { UserRole } from "@prisma/client";
import { prisma } from "../../lib/prisma.js";
import type { AuthUser } from "../../types/express.js";
import { loadCoaMonthReport } from "../coa-performance/coa-performance.service.js";
import type { AudienceFilterInput } from "./broadcasts.schemas.js";
import { AUDIENCE_PRESET_KEYS } from "./broadcasts.schemas.js";

export type AudiencePresetKey = (typeof AUDIENCE_PRESET_KEYS)[number];

export type AudiencePresetMeta = {
  key: AudiencePresetKey;
  label: string;
  description: string;
  /** Uses month performance report when resolving. */
  needsMonth: boolean;
  allowsUserPick: boolean;
  /** UI group for scalable filter pickers. */
  group: "performance" | "roles" | "directory";
};

type ReportRow = Awaited<
  ReturnType<typeof loadCoaMonthReport>
>["rows"][number];

export type AudienceResolveContext = {
  actor: AuthUser;
  month: string;
  filter: AudienceFilterInput;
  reportRows: ReportRow[];
  reportById: Map<string, ReportRow>;
};

export type ResolvedAudienceUser = {
  id: string;
  name: string;
  email: string;
  role: string;
  workingDistrict?: string;
  performance?: ReportRow;
};

type AudienceResolver = (
  ctx: AudienceResolveContext,
) => Promise<ResolvedAudienceUser[]> | ResolvedAudienceUser[];

type AudiencePresetDef = AudiencePresetMeta & {
  /** Load COA month report before resolve. */
  needsReport: boolean;
  resolve: AudienceResolver;
};

function fromReportRows(
  rows: ReportRow[],
): ResolvedAudienceUser[] {
  return rows.map((row) => ({
    id: row.coa.id,
    name: row.coa.name,
    email: row.coa.email,
    role: "COMMUNITY_OPPORTUNITY_ASSOCIATE",
    workingDistrict: row.coa.workingDistrict,
    performance: row,
  }));
}

/**
 * Registry of audience presets. Add new filters here — schemas, `/meta`,
 * and Compose stay in sync when the key is also listed in AUDIENCE_PRESET_KEYS.
 */
export const AUDIENCE_PRESET_REGISTRY: Record<
  AudiencePresetKey,
  AudiencePresetDef
> = {
  active_coas: {
    key: "active_coas",
    label: "All active COAs",
    description: "Every active Community Opportunity Associate.",
    needsMonth: false,
    allowsUserPick: false,
    group: "roles",
    needsReport: true,
    resolve: (ctx) => fromReportRows(ctx.reportRows),
  },
  coa_zero_performance: {
    key: "coa_zero_performance",
    label: "COAs at 0% overall",
    description:
      "Active COAs with 0% overall attainment for the selected month.",
    needsMonth: true,
    allowsUserPick: false,
    group: "performance",
    needsReport: true,
    resolve: (ctx) =>
      fromReportRows(ctx.reportRows.filter((r) => r.overallPercent === 0)),
  },
  coa_positive_performance: {
    key: "coa_positive_performance",
    label: "COAs above 0% overall",
    description:
      "Active COAs with any attainment above 0% — use after zero-performance warnings so the rest are not emailed twice.",
    needsMonth: true,
    allowsUserPick: false,
    group: "performance",
    needsReport: true,
    resolve: (ctx) =>
      fromReportRows(ctx.reportRows.filter((r) => r.overallPercent > 0)),
  },
  coa_at_risk: {
    key: "coa_at_risk",
    label: "COAs at risk (<40%)",
    description: "Active COAs under 40% overall for the selected month.",
    needsMonth: true,
    allowsUserPick: false,
    group: "performance",
    needsReport: true,
    resolve: (ctx) =>
      fromReportRows(ctx.reportRows.filter((r) => r.overallPercent < 40)),
  },
  active_tcs: {
    key: "active_tcs",
    label: "All active TCs",
    description: "Every active Territory Coordinator.",
    needsMonth: false,
    allowsUserPick: false,
    group: "roles",
    needsReport: false,
    resolve: async (ctx) =>
      listActiveUsers(ctx, ["TERRITORY_COORDINATOR"]),
  },
  all_active_users: {
    key: "all_active_users",
    label: "All active staff",
    description: "Every active SAMU user account (all roles).",
    needsMonth: false,
    allowsUserPick: false,
    group: "roles",
    needsReport: false,
    resolve: async (ctx) => listActiveUsers(ctx),
  },
  selected_users: {
    key: "selected_users",
    label: "Selected users",
    description: "Pick specific people from the directory.",
    needsMonth: false,
    allowsUserPick: true,
    group: "directory",
    needsReport: true,
    resolve: async (ctx) => {
      const users = await prisma.user.findMany({
        where: {
          id: { in: ctx.filter.userIds ?? [] },
          status: "active",
        },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          workingDistrict: true,
        },
        orderBy: { name: "asc" },
      });
      return users.map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        role: u.role,
        workingDistrict: u.workingDistrict ?? undefined,
        performance: ctx.reportById.get(u.id),
      }));
    },
  },
};

async function listActiveUsers(
  _ctx: AudienceResolveContext,
  roles?: UserRole[],
): Promise<ResolvedAudienceUser[]> {
  const users = await prisma.user.findMany({
    where: {
      status: "active",
      ...(roles ? { role: { in: roles } } : {}),
    },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      workingDistrict: true,
    },
    orderBy: { name: "asc" },
  });
  return users.map((u) => ({
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role,
    workingDistrict: u.workingDistrict ?? undefined,
    performance: undefined,
  }));
}

export function listAudiencePresetMeta(): AudiencePresetMeta[] {
  return AUDIENCE_PRESET_KEYS.map((key) => {
    const def = AUDIENCE_PRESET_REGISTRY[key];
    return {
      key: def.key,
      label: def.label,
      description: def.description,
      needsMonth: def.needsMonth,
      allowsUserPick: def.allowsUserPick,
      group: def.group,
    };
  });
}

export async function resolveAudienceUsers(
  actor: AuthUser,
  month: string,
  filter: AudienceFilterInput,
): Promise<ResolvedAudienceUser[]> {
  const def = AUDIENCE_PRESET_REGISTRY[filter.preset];
  let reportRows: ReportRow[] = [];
  if (def.needsReport) {
    // Unscoped COA board — caller already passed broadcast RBAC (Admin/Ops/Irembo).
    const report = await loadCoaMonthReport(month);
    reportRows = report.rows;
  }
  const reportById = new Map(reportRows.map((row) => [row.coa.id, row]));
  return def.resolve({
    actor,
    month,
    filter,
    reportRows,
    reportById,
  });
}
