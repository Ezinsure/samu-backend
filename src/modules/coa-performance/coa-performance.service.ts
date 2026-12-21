import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma.js";
import { errors } from "../../lib/errors.js";
import {
  getSignedObjectUrl,
  uploadCoaEvidenceFile,
  uploadObject,
} from "../../lib/storage.js";
import type { AuthUser } from "../../types/express.js";
import {
  ensureCoaMetricCatalog,
  listEnabledMetricsCatalog,
  listMetrics,
} from "../coa-metrics/coa-metrics.service.js";
import {
  getVariant,
  normalizeClientForVariant,
  type NormalizedClientRow,
} from "../coa-metrics/coa-metric-variants.service.js";
import { bindSerialFromHolderBalance } from "../stock/stock-balance.service.js";
import {
  assertUnitSetMatchesVariant,
  consumeUnits,
  restoreUnitsForRef,
} from "../stock/stock-sales.service.js";
import { csvEscape, csvEscapeId } from "../../lib/csv.js";
import { normalizeNidDigits } from "../../lib/field-validation.js";
import {
  CLIENT_FIELD_REQUIREMENTS,
  CLIENT_GEO_REQUIREMENTS,
  type AdminEvidenceQuery,
  type CreatePerformanceEntryInput,
  type EnrichLegacyEvidenceInput,
  type UpdateEvidenceClientInput,
} from "./coa-performance.schemas.js";
import { PARTNER_EZINSURE } from "../partners/partners.schemas.js";
import {
  countLoggedApplicants,
  countVerifiedApplicants,
} from "../partners/partners.service.js";

const ALLOWED_EVIDENCE_TYPES = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

const MAX_EVIDENCE_BYTES = 10 * 1024 * 1024;

/** COAs are scored against monthly targets. */
function hasPerformanceTargets(role: AuthUser["role"]): boolean {
  return role === "COMMUNITY_OPPORTUNITY_ASSOCIATE";
}

/** Office staff + COAs may log evidence (walk-ins at HQ). */
function canLogPerformance(role: AuthUser["role"]): boolean {
  return (
    role === "ADMIN" ||
    role === "OPERATIONS_MANAGER" ||
    role === "COMMUNITY_OPPORTUNITY_ASSOCIATE"
  );
}

/** Upload docs/GPS for performance or sales evidence (includes TCs). */
function canUploadEvidence(role: AuthUser["role"]): boolean {
  return (
    canLogPerformance(role) || role === "TERRITORY_COORDINATOR"
  );
}

/** @deprecated Prefer canLogPerformance / hasPerformanceTargets. */
function canActAsCoa(role: AuthUser["role"]): boolean {
  return canLogPerformance(role);
}

function isHoStaff(role: AuthUser["role"]): boolean {
  return role === "ADMIN" || role === "OPERATIONS_MANAGER";
}

function currentUtcMonth(): string {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

function monthBounds(month: string): { start: Date; end: Date } {
  const [yRaw, mRaw] = month.split("-");
  const y = Number(yRaw);
  const m = Number(mRaw);
  return {
    start: new Date(Date.UTC(y, m - 1, 1)),
    end: new Date(Date.UTC(y, m, 1)),
  };
}

function blankToNull(value?: string): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

async function assertAccountRefAvailable(
  accountRef: string | null | undefined,
  excludeClientId?: string,
) {
  const ref = blankToNull(accountRef ?? undefined);
  if (!ref) return;
  const existing = await prisma.coaEvidenceClient.findFirst({
    where: {
      accountRef: ref,
      ...(excludeClientId ? { id: { not: excludeClientId } } : {}),
    },
    select: {
      id: true,
      fullName: true,
      entry: {
        select: {
          month: true,
          coa: { select: { name: true } },
        },
      },
    },
  });
  if (existing) {
    throw errors.conflict(
      `Account number "${ref}" is already logged for ${existing.fullName} (${existing.entry.coa.name}, ${existing.entry.month})`,
    );
  }
}

type MetricTotals = {
  clients: number;
  complete: number;
  incomplete: number;
  files: number;
  /** File uploads on entries with no client rows (pre–client_rows migration). */
  legacyFiles: number;
};

type EntryForTotals = {
  metricId: string;
  clientRows: Array<{ completionStatus: string }>;
  _count: { clientRows: number; files: number };
};

function emptyMetricTotals(): MetricTotals {
  return {
    clients: 0,
    complete: 0,
    incomplete: 0,
    files: 0,
    legacyFiles: 0,
  };
}

function accumulateEntryTotals(
  totalsByMetric: Map<string, MetricTotals>,
  entry: EntryForTotals,
) {
  const prev = totalsByMetric.get(entry.metricId) ?? emptyMetricTotals();
  let complete = 0;
  let incomplete = 0;
  for (const row of entry.clientRows) {
    if (row.completionStatus === "incomplete") incomplete += 1;
    else complete += 1;
  }
  const legacyFiles = entry._count.clientRows === 0 ? entry._count.files : 0;
  totalsByMetric.set(entry.metricId, {
    clients: prev.clients + entry._count.clientRows,
    complete: prev.complete + complete,
    incomplete: prev.incomplete + incomplete,
    files: prev.files + entry._count.files,
    legacyFiles: prev.legacyFiles + legacyFiles,
  });
}

function computeProgressRows(
  enabled: Awaited<ReturnType<typeof listMetrics>>,
  totalsByMetric: Map<string, MetricTotals>,
  extras: {
    iremboCount: number;
    ezinsureLogged: number;
    ezinsureVerified: number;
  },
) {
  return enabled.map((metric) => {
    const totals = totalsByMetric.get(metric.id) ?? emptyMetricTotals();
    let actual = 0;
    let verified: number | null = null;
    let incomplete: number | null = null;
    if (metric.evidenceType === "auto_irembo") {
      actual = extras.iremboCount;
    } else if (metric.key === "ezinsure_agents_applied") {
      actual = extras.ezinsureLogged;
      verified = extras.ezinsureVerified;
    } else if (metric.key === "bk_accounts") {
      // Primary progress = completed accounts only; incomplete tracked separately.
      actual = totals.complete;
      incomplete = totals.incomplete;
    } else if (metric.evidenceType === "client_rows") {
      // Structured client rows + legacy file-only evidence from before the
      // metric moved off file_upload (e.g. smartphone instalments).
      actual = totals.clients + totals.legacyFiles;
    } else if (metric.evidenceType === "file_upload") {
      actual = totals.files;
    }

    return {
      metric,
      actual,
      /** Structured client rows counted toward actual (client_rows metrics). */
      clients: totals.clients,
      /**
       * File-only evidence from before client capture (still counted in actual).
       * Used by UI to explain progress without listing clients.
       */
      legacyFiles: totals.legacyFiles,
      verified,
      incomplete,
      target: metric.monthlyTarget,
      remaining: Math.max(0, metric.monthlyTarget - actual),
      percent:
        metric.monthlyTarget > 0
          ? Math.min(100, Math.round((actual / metric.monthlyTarget) * 100))
          : 0,
      met: actual >= metric.monthlyTarget,
    };
  });
}

async function progressForCoa(
  coaUserId: string,
  period: string,
  metrics: Awaited<ReturnType<typeof listMetrics>>,
) {
  const enabled = metrics.filter((m) => m.enabled);
  const entries = await prisma.coaPerformanceEntry.findMany({
    where: { coaUserId, month: period },
    include: {
      clientRows: { select: { completionStatus: true } },
      _count: { select: { clientRows: true, files: true } },
    },
  });

  const totalsByMetric = new Map<string, MetricTotals>();
  for (const entry of entries) {
    accumulateEntryTotals(totalsByMetric, entry);
  }

  const { start, end } = monthBounds(period);
  const needsEzinsure = enabled.some((m) => m.key === "ezinsure_agents_applied");
  const [iremboCount, ezinsureLogged, ezinsureVerified] = await Promise.all([
    prisma.agent.count({
      where: {
        recruitedByUserId: coaUserId,
        createdAt: { gte: start, lt: end },
      },
    }),
    needsEzinsure
      ? countLoggedApplicants({
          partnerKey: PARTNER_EZINSURE,
          loggedByUserId: coaUserId,
          month: period,
        })
      : Promise.resolve(0),
    needsEzinsure
      ? countVerifiedApplicants({
          partnerKey: PARTNER_EZINSURE,
          loggedByUserId: coaUserId,
          month: period,
        })
      : Promise.resolve(0),
  ]);

  return computeProgressRows(enabled, totalsByMetric, {
    iremboCount,
    ezinsureLogged,
    ezinsureVerified,
  });
}

export async function getMyProgress(viewer: AuthUser, month?: string) {
  if (!canLogPerformance(viewer.role)) throw errors.forbidden();

  const period =
    month && /^\d{4}-\d{2}$/.test(month) ? month : currentUtcMonth();
  const metrics = await listMetrics(viewer, { includeDisabled: false });
  const rows = await progressForCoa(viewer.id, period, metrics);

  // Office staff log walk-ins without imihigo targets.
  if (!hasPerformanceTargets(viewer.role)) {
    return {
      month: period,
      officeMode: true as const,
      rows: rows.map((row) => ({
        ...row,
        target: 0,
        remaining: 0,
        percent: 0,
        met: false,
      })),
    };
  }

  return { month: period, officeMode: false as const, rows };
}

function assertHoStaff(viewer: AuthUser) {
  if (!isHoStaff(viewer.role)) throw errors.forbidden();
}

/**
 * COA month board (no RBAC). Used by Admin report (after HO check) and by
 * broadcast audience resolve so Irembo partners can email COA presets.
 */
export async function loadCoaMonthReport(month?: string) {
  const period =
    month && /^\d{4}-\d{2}$/.test(month) ? month : currentUtcMonth();
  const metrics = await listEnabledMetricsCatalog();
  const enabled = metrics.filter((m) => m.enabled);

  const coas = await prisma.user.findMany({
    where: { role: "COMMUNITY_OPPORTUNITY_ASSOCIATE", status: "active" },
    select: {
      id: true,
      name: true,
      email: true,
      phone: true,
      workingDistrict: true,
    },
    orderBy: { name: "asc" },
  });

  if (coas.length === 0) {
    return {
      month: period,
      metrics: enabled,
      rows: [],
      totals: { coaCount: 0, averageOverallPercent: 0 },
    };
  }

  const coaIds = coas.map((c) => c.id);
  const { start, end } = monthBounds(period);
  const needsEzinsure = enabled.some((m) => m.key === "ezinsure_agents_applied");
  const needsIrembo = enabled.some((m) => m.evidenceType === "auto_irembo");

  // Fixed query budget (not O(COAs)): entries + optional groupBys in parallel.
  const [entries, iremboGroups, applicantGroups] = await Promise.all([
    prisma.coaPerformanceEntry.findMany({
      where: { month: period, coaUserId: { in: coaIds } },
      select: {
        coaUserId: true,
        metricId: true,
        clientRows: { select: { completionStatus: true } },
        _count: { select: { clientRows: true, files: true } },
      },
    }),
    needsIrembo
      ? prisma.agent.groupBy({
          by: ["recruitedByUserId"],
          where: {
            recruitedByUserId: { in: coaIds },
            createdAt: { gte: start, lt: end },
          },
          _count: { _all: true },
        })
      : Promise.resolve([]),
    needsEzinsure
      ? prisma.partnerApplicant.groupBy({
          by: ["loggedByUserId", "verificationStatus"],
          where: {
            partnerKey: PARTNER_EZINSURE,
            month: period,
            loggedByUserId: { in: coaIds },
          },
          _count: { _all: true },
        })
      : Promise.resolve([]),
  ]);

  const totalsByCoa = new Map<string, Map<string, MetricTotals>>();
  for (const entry of entries) {
    let map = totalsByCoa.get(entry.coaUserId);
    if (!map) {
      map = new Map();
      totalsByCoa.set(entry.coaUserId, map);
    }
    accumulateEntryTotals(map, entry);
  }

  const iremboByCoa = new Map<string, number>();
  for (const row of iremboGroups) {
    if (row.recruitedByUserId) {
      iremboByCoa.set(row.recruitedByUserId, row._count._all);
    }
  }

  const ezinsureLoggedByCoa = new Map<string, number>();
  const ezinsureVerifiedByCoa = new Map<string, number>();
  for (const row of applicantGroups) {
    const logged = ezinsureLoggedByCoa.get(row.loggedByUserId) ?? 0;
    ezinsureLoggedByCoa.set(row.loggedByUserId, logged + row._count._all);
    if (row.verificationStatus === "verified") {
      ezinsureVerifiedByCoa.set(
        row.loggedByUserId,
        (ezinsureVerifiedByCoa.get(row.loggedByUserId) ?? 0) + row._count._all,
      );
    }
  }

  const rows = coas.map((coa) => {
    const progress = computeProgressRows(
      enabled,
      totalsByCoa.get(coa.id) ?? new Map(),
      {
        iremboCount: iremboByCoa.get(coa.id) ?? 0,
        ezinsureLogged: ezinsureLoggedByCoa.get(coa.id) ?? 0,
        ezinsureVerified: ezinsureVerifiedByCoa.get(coa.id) ?? 0,
      },
    );
    const metricsMet = progress.filter((p) => p.met).length;
    const overallPercent =
      progress.length === 0
        ? 0
        : Math.round(
            progress.reduce((sum, p) => sum + p.percent, 0) / progress.length,
          );
    return {
      coa: {
        id: coa.id,
        name: coa.name,
        email: coa.email,
        phone: coa.phone ?? undefined,
        workingDistrict: coa.workingDistrict ?? undefined,
      },
      progress,
      metricsMet,
      metricsTotal: progress.length,
      overallPercent,
    };
  });

  return {
    month: period,
    metrics: enabled,
    rows,
    totals: {
      coaCount: rows.length,
      averageOverallPercent:
        rows.length === 0
          ? 0
          : Math.round(
              rows.reduce((s, r) => s + r.overallPercent, 0) / rows.length,
            ),
    },
  };
}

/** Admin national board: every active COA vs shared enabled metrics for a month. */
export async function getAdminMonthReport(viewer: AuthUser, month?: string) {
  assertHoStaff(viewer);
  return loadCoaMonthReport(month);
}

export function adminReportToCsv(
  report: Awaited<ReturnType<typeof loadCoaMonthReport>>,
): string {
  const metricKeys = report.metrics.map((m) => m.key);
  const header = [
    "coaName",
    "email",
    "workingDistrict",
    "metricsMet",
    "metricsTotal",
    "overallPercent",
    ...metricKeys.flatMap((key) =>
      key === "ezinsure_agents_applied"
        ? [`${key}_logged`, `${key}_verified`, `${key}_target`]
        : [`${key}_actual`, `${key}_target`],
    ),
  ].join(",");

  const lines = report.rows.map((row) => {
    const byKey = new Map(row.progress.map((p) => [p.metric.key, p]));
    const metricCols = metricKeys.flatMap((key) => {
      const p = byKey.get(key);
      if (key === "ezinsure_agents_applied") {
        return [p?.actual ?? 0, p?.verified ?? 0, p?.target ?? 0];
      }
      return [p?.actual ?? 0, p?.target ?? 0];
    });
    return [
      csvEscape(row.coa.name),
      csvEscape(row.coa.email),
      csvEscape(row.coa.workingDistrict),
      row.metricsMet,
      row.metricsTotal,
      row.overallPercent,
      ...metricCols,
    ].join(",");
  });

  return `${header}\n${lines.join("\n")}\n`;
}

/** Admin drill-down: one COA's progress + evidence entries for the month. */
export async function getAdminCoaDetail(
  viewer: AuthUser,
  coaUserId: string,
  month?: string,
) {
  assertHoStaff(viewer);
  const period =
    month && /^\d{4}-\d{2}$/.test(month) ? month : currentUtcMonth();

  const coa = await prisma.user.findFirst({
    where: {
      id: coaUserId,
      role: "COMMUNITY_OPPORTUNITY_ASSOCIATE",
    },
    select: {
      id: true,
      name: true,
      email: true,
      phone: true,
      workingDistrict: true,
      workingProvince: true,
    },
  });
  if (!coa) throw errors.notFound("COA not found");

  const metrics = await listMetrics(viewer, { includeDisabled: false });
  const progress = await progressForCoa(coa.id, period, metrics);

  const entryRows = await prisma.coaPerformanceEntry.findMany({
    where: { coaUserId: coa.id, month: period },
    include: {
      metric: {
        select: { key: true, label: true, evidenceType: true },
      },
      clientRows: { orderBy: { createdAt: "desc" } },
      files: { orderBy: { createdAt: "desc" } },
      _count: { select: { clientRows: true, files: true } },
    },
    orderBy: { loggedAt: "desc" },
    take: 200,
  });

  return {
    month: period,
    coa: {
      id: coa.id,
      name: coa.name,
      email: coa.email,
      phone: coa.phone ?? undefined,
      workingDistrict: coa.workingDistrict ?? undefined,
      workingProvince: coa.workingProvince ?? undefined,
    },
    progress,
    entries: entryRows.map(toPublicEntry),
  };
}

function toPublicEntry(entry: {
  id: string;
  metricId: string;
  coaUserId: string;
  month: string;
  notes: string | null;
  loggedAt: Date;
  createdAt: Date;
  metric?: { key: string; label: string; evidenceType: string };
  clientRows?: Array<{
    id: string;
    fullName: string;
    phone: string | null;
    email: string | null;
    nidNumber: string | null;
    accountRef: string | null;
    simNumber: string | null;
    variantKey?: string | null;
    data?: Prisma.JsonValue | null;
    gpsLat?: number | null;
    gpsLng?: number | null;
    gpsPhotoKey?: string | null;
    stockUnitIds?: string[];
    completionStatus?: "complete" | "incomplete";
    customerReturnedAt?: Date | null;
    customerReturnReason?: string | null;
    createdAt: Date;
  }>;
  files?: Array<{
    id: string;
    originalName: string;
    contentType: string;
    sizeBytes: number;
    createdAt: Date;
  }>;
  _count?: { clientRows: number; files: number };
}) {
  return {
    id: entry.id,
    metricId: entry.metricId,
    metricKey: entry.metric?.key,
    metricLabel: entry.metric?.label,
    evidenceType: entry.metric?.evidenceType,
    month: entry.month,
    notes: entry.notes ?? undefined,
    loggedAt: entry.loggedAt.toISOString(),
    createdAt: entry.createdAt.toISOString(),
    clients: (entry.clientRows ?? []).map((c) => ({
      id: c.id,
      fullName: c.fullName,
      phone: c.phone ?? undefined,
      email: c.email ?? undefined,
      nidNumber: c.nidNumber ?? undefined,
      accountRef: c.accountRef ?? undefined,
      simNumber: c.simNumber ?? undefined,
      variantKey: c.variantKey ?? undefined,
      data:
        c.data && typeof c.data === "object" && !Array.isArray(c.data)
          ? (c.data as Record<string, unknown>)
          : undefined,
      gpsLat: c.gpsLat ?? undefined,
      gpsLng: c.gpsLng ?? undefined,
      gpsPhotoKey: c.gpsPhotoKey ?? undefined,
      stockUnitIds: c.stockUnitIds ?? [],
      completionStatus: c.completionStatus ?? "complete",
      customerReturnedAt: c.customerReturnedAt?.toISOString(),
      customerReturnReason: c.customerReturnReason ?? undefined,
      createdAt: c.createdAt.toISOString(),
    })),
    files: (entry.files ?? []).map((f) => ({
      id: f.id,
      originalName: f.originalName,
      contentType: f.contentType,
      sizeBytes: f.sizeBytes,
      createdAt: f.createdAt.toISOString(),
    })),
    clientCount: entry._count?.clientRows ?? entry.clientRows?.length ?? 0,
    fileCount: entry._count?.files ?? entry.files?.length ?? 0,
  };
}

function isYearMonth(value?: string): value is string {
  return Boolean(value && /^\d{4}-\d{2}$/.test(value));
}

export async function listMyEntries(
  viewer: AuthUser,
  opts: {
    month?: string;
    monthFrom?: string;
    monthTo?: string;
    metricKey?: string;
  } = {},
) {
  if (!canActAsCoa(viewer.role)) throw errors.forbidden();

  const hasRange = isYearMonth(opts.monthFrom) || isYearMonth(opts.monthTo);
  const month = isYearMonth(opts.month) ? opts.month : currentUtcMonth();
  const monthFrom = isYearMonth(opts.monthFrom)
    ? opts.monthFrom
    : hasRange
      ? month
      : undefined;
  const monthTo = isYearMonth(opts.monthTo)
    ? opts.monthTo
    : hasRange
      ? month
      : undefined;

  if (monthFrom && monthTo && monthFrom > monthTo) {
    throw errors.badRequest("monthFrom must be on or before monthTo");
  }

  const metric = opts.metricKey
    ? await prisma.coaMetric.findUnique({ where: { key: opts.metricKey } })
    : null;
  if (opts.metricKey && !metric) throw errors.notFound("Metric not found");

  const monthFilter =
    monthFrom && monthTo
      ? { gte: monthFrom, lte: monthTo }
      : month;

  const rows = await prisma.coaPerformanceEntry.findMany({
    where: {
      coaUserId: viewer.id,
      month: monthFilter,
      ...(metric ? { metricId: metric.id } : {}),
    },
    include: {
      metric: {
        select: { key: true, label: true, evidenceType: true },
      },
      clientRows: { orderBy: { createdAt: "desc" } },
      files: { orderBy: { createdAt: "desc" } },
      _count: { select: { clientRows: true, files: true } },
    },
    orderBy: [{ month: "desc" }, { loggedAt: "desc" }],
    take: monthFrom && monthTo ? 400 : 100,
  });

  return {
    month,
    monthFrom: monthFrom ?? month,
    monthTo: monthTo ?? month,
    data: rows.map(toPublicEntry),
  };
}

/**
 * Read-only Irembo recruits for Logged evidence (auto_irembo metric).
 * Matches overview count: agents with recruitedByUserId in the month range.
 */
export async function listIremboRecruits(
  viewer: AuthUser,
  opts: {
    month?: string;
    monthFrom?: string;
    monthTo?: string;
  } = {},
) {
  if (!canActAsCoa(viewer.role)) throw errors.forbidden();

  const hasRange = isYearMonth(opts.monthFrom) || isYearMonth(opts.monthTo);
  const month = isYearMonth(opts.month) ? opts.month : currentUtcMonth();
  const monthFrom = isYearMonth(opts.monthFrom)
    ? opts.monthFrom
    : hasRange
      ? month
      : month;
  const monthTo = isYearMonth(opts.monthTo)
    ? opts.monthTo
    : hasRange
      ? month
      : month;

  if (monthFrom > monthTo) {
    throw errors.badRequest("monthFrom must be on or before monthTo");
  }

  const { start } = monthBounds(monthFrom);
  const { end } = monthBounds(monthTo);

  const agents = await prisma.agent.findMany({
    where: {
      recruitedByUserId: viewer.id,
      createdAt: { gte: start, lt: end },
    },
    select: {
      id: true,
      code: true,
      name: true,
      phone: true,
      email: true,
      status: true,
      reviewStatus: true,
      geoDistrict: true,
      geoSector: true,
      createdAt: true,
    },
    orderBy: { createdAt: "desc" },
    take: 500,
  });

  return {
    monthFrom,
    monthTo,
    data: agents.map((agent) => ({
      id: agent.id,
      code: agent.code,
      name: agent.name,
      phone: agent.phone,
      email: agent.email ?? undefined,
      status: agent.status,
      reviewStatus: agent.reviewStatus,
      district: agent.geoDistrict,
      sector: agent.geoSector,
      /** Invite public form uses pending_review; COA-created agents are accepted. */
      source:
        agent.reviewStatus === "pending_review"
          ? ("invite_link" as const)
          : ("coa_logged" as const),
      createdAt: agent.createdAt.toISOString(),
    })),
  };
}

export async function createEntry(
  input: CreatePerformanceEntryInput,
  actor: AuthUser,
) {
  if (!canActAsCoa(actor.role)) throw errors.forbidden();

  // Align evidenceType with catalog before validating (phones were stuck on
  // file_upload until ensureCoaMetricCatalog ran).
  await ensureCoaMetricCatalog();

  const metric = await prisma.coaMetric.findUnique({
    where: { key: input.metricKey },
    include: {
      variants: {
        where: { enabled: true },
        orderBy: { sortOrder: "asc" },
      },
    },
  });
  if (!metric || !metric.enabled) {
    throw errors.badRequest("Metric is unavailable");
  }

  if (metric.evidenceType === "auto_irembo") {
    throw errors.badRequest(
      "Irembo applications are counted automatically from your recruits",
    );
  }

  if (metric.evidenceType === "file_upload") {
    throw errors.badRequest(
      "Use the evidence file upload endpoint for this metric",
    );
  }

  // client_rows
  const clients = input.clients ?? [];
  if (clients.length === 0) {
    throw errors.badRequest("Add at least one client row");
  }

  const hasVariants = metric.variants.length > 0;
  const resolvedVariantKey =
    input.variantKey?.trim() ||
    clients.find((c) => c.variantKey)?.variantKey?.trim() ||
    (hasVariants ? metric.variants[0]?.key : undefined);

  if (hasVariants && !resolvedVariantKey) {
    throw errors.badRequest("Choose a logging option for this metric");
  }

  type EntryClientRow = NormalizedClientRow & {
    completionStatus?: "complete" | "incomplete";
  };
  let normalized: EntryClientRow[] = [];

  if (hasVariants && resolvedVariantKey) {
    const variant = await getVariant(metric.key, resolvedVariantKey);
    normalized = clients.map((client, index) =>
      normalizeClientForVariant(
        {
          ...client,
          fullName: client.fullName,
          data: client.data,
          gpsLat: client.gpsLat,
          gpsLng: client.gpsLng,
          gpsPhotoKey: client.gpsPhotoKey,
        },
        variant.fieldSchema,
        variant.key,
        index,
      ),
    );
  } else {
    const required = CLIENT_FIELD_REQUIREMENTS[metric.key] ?? ["phone"];
    const geoRule = CLIENT_GEO_REQUIREMENTS[metric.key];
    for (const [index, client] of clients.entries()) {
      if (!client.fullName?.trim()) {
        throw errors.badRequest(`Client ${index + 1}: name is required`);
      }
      for (const field of required) {
        const value = client[field];
        if (!value || !String(value).trim()) {
          throw errors.badRequest(
            `Client ${index + 1}: ${field} is required for this metric`,
          );
        }
      }
      if (required.includes("nidNumber")) {
        const nid = normalizeNidDigits(String(client.nidNumber ?? ""));
        if (nid.length !== 16) {
          throw errors.badRequest(
            `Client ${index + 1}: National ID must be exactly 16 digits`,
          );
        }
      }
      if (geoRule?.required) {
        const geo = {
          province:
            blankToNull(client.province) ??
            blankToNull(
              typeof client.data?.province === "string"
                ? client.data.province
                : undefined,
            ),
          district:
            blankToNull(client.district) ??
            blankToNull(
              typeof client.data?.district === "string"
                ? client.data.district
                : undefined,
            ),
          sector:
            blankToNull(client.sector) ??
            blankToNull(
              typeof client.data?.sector === "string"
                ? client.data.sector
                : undefined,
            ),
          cell:
            blankToNull(client.cell) ??
            blankToNull(
              typeof client.data?.cell === "string"
                ? client.data.cell
                : undefined,
            ),
        };
        const needed =
          geoRule.depth === "cell"
            ? (["province", "district", "sector", "cell"] as const)
            : (["province", "district", "sector"] as const);
        for (const geoField of needed) {
          if (!geo[geoField]) {
            throw errors.badRequest(
              `Client ${index + 1}: ${geoField} is required for this metric`,
            );
          }
        }
      }
    }
    normalized = clients.map((c) => {
      const province =
        blankToNull(c.province) ??
        blankToNull(
          typeof c.data?.province === "string" ? c.data.province : undefined,
        );
      const district =
        blankToNull(c.district) ??
        blankToNull(
          typeof c.data?.district === "string" ? c.data.district : undefined,
        );
      const sector =
        blankToNull(c.sector) ??
        blankToNull(
          typeof c.data?.sector === "string" ? c.data.sector : undefined,
        );
      const cell =
        blankToNull(c.cell) ??
        blankToNull(
          typeof c.data?.cell === "string" ? c.data.cell : undefined,
        );
      const geoData = geoRule
        ? {
            province,
            district,
            sector,
            ...(geoRule.depth === "cell" || cell ? { cell } : {}),
          }
        : null;
      const accountRef = blankToNull(c.accountRef);
      const nidRaw = blankToNull(c.nidNumber);
      return {
        fullName: c.fullName!.trim(),
        phone: blankToNull(c.phone),
        email: blankToNull(c.email),
        nidNumber: nidRaw ? normalizeNidDigits(nidRaw) : null,
        accountRef,
        simNumber: blankToNull(c.simNumber),
        variantKey: null,
        data: geoData,
        gpsLat: null,
        gpsLng: null,
        gpsPhotoKey: null,
        stockUnitIds: c.stockUnitIds ?? [],
        completionStatus:
          metric.key === "bk_accounts" && !accountRef
            ? ("incomplete" as const)
            : ("complete" as const),
      };
    });
  }

  // Internet variants: SIM may be free-text (quantity pool); routers need stock
  // pick unless logged with a pre-system manual serial.
  if (metric.key === "internet_subscriptions" && resolvedVariantKey) {
    for (const [index, client] of normalized.entries()) {
      if (resolvedVariantKey === "sim") {
        if (!client.stockUnitIds.length && !client.simNumber?.trim()) {
          throw errors.badRequest(
            `Client ${index + 1}: enter the SIM serial sold to this customer`,
          );
        }
      } else if (!client.stockUnitIds.length) {
        const routerSerial =
          typeof client.data?.routerSerial === "string"
            ? client.data.routerSerial.trim()
            : "";
        if (client.manualSerial) {
          if (routerSerial.length < 3) {
            throw errors.badRequest(
              `Client ${index + 1}: enter the router serial manually`,
            );
          }
          if (!client.simNumber?.trim()) {
            throw errors.badRequest(
              `Client ${index + 1}: enter the 4G SIM serial given with this router`,
            );
          }
        } else {
          throw errors.badRequest(
            `Client ${index + 1}: pick the router serial from your stock`,
          );
        }
      }
    }
  }

  if (metric.key === "smartphone_installments") {
    for (const [index, client] of normalized.entries()) {
      if (!client.stockUnitIds.length) {
        throw errors.badRequest(
          `Client ${index + 1}: pick the smartphone serial from your stock`,
        );
      }
    }
  }

  // Fail fast on duplicate BK account numbers before opening the transaction.
  const seenRefs = new Set<string>();
  for (const [index, client] of normalized.entries()) {
    const ref = blankToNull(client.accountRef ?? undefined);
    if (!ref) continue;
    if (seenRefs.has(ref)) {
      throw errors.badRequest(
        `Client ${index + 1}: account number "${ref}" is duplicated in this submission`,
      );
    }
    seenRefs.add(ref);
    await assertAccountRefAvailable(ref);
  }

  const entryId = await prisma.$transaction(async (tx) => {
    const created = await tx.coaPerformanceEntry.create({
      data: {
        metricId: metric.id,
        coaUserId: actor.id,
        month: input.month,
        notes: input.notes?.trim() || null,
      },
    });

    for (const client of normalized) {
      const completionStatus =
        "completionStatus" in client && client.completionStatus
          ? client.completionStatus
          : "complete";
      const row = await tx.coaEvidenceClient.create({
        data: {
          entryId: created.id,
          fullName: client.fullName,
          phone: client.phone,
          email: client.email,
          nidNumber: client.nidNumber,
          accountRef: client.accountRef,
          simNumber: client.simNumber,
          variantKey: client.variantKey,
          data: (client.data ?? undefined) as Prisma.InputJsonValue | undefined,
          gpsLat: client.gpsLat,
          gpsLng: client.gpsLng,
          gpsPhotoKey: client.gpsPhotoKey,
          stockUnitIds: client.stockUnitIds,
          completionStatus,
        },
      });

      if (metric.key === "ezinsure_agents_applied") {
        const geo = (client.data ?? {}) as {
          province?: string | null;
          district?: string | null;
          sector?: string | null;
          cell?: string | null;
        };
        await tx.partnerApplicant.create({
          data: {
            partnerKey: PARTNER_EZINSURE,
            fullName: client.fullName,
            phone: client.phone,
            email: client.email,
            nidNumber: client.nidNumber,
            province: geo.province ?? null,
            district: geo.district ?? null,
            sector: geo.sector ?? null,
            cell: geo.cell ?? null,
            month: input.month,
            loggedByUserId: actor.id,
            entryId: created.id,
            clientRowId: row.id,
          },
        });
      }

      if (metric.key === "internet_subscriptions" && resolvedVariantKey) {
        const stockUnitIds = [...client.stockUnitIds];
        let simSerial = client.simNumber?.trim() || "";

        const pickedUnits =
          stockUnitIds.length > 0
            ? await tx.stockUnit.findMany({
                where: { id: { in: stockUnitIds } },
                include: { type: true },
              })
            : [];
        const alreadyHasSim = pickedUnits.some((u) => u.type.key === "sim_4g");

        if (simSerial && !alreadyHasSim) {
          const simType = await tx.stockItemType.findUnique({
            where: { key: "sim_4g" },
          });
          if (simType?.trackingMode === "quantity") {
            const bound = await bindSerialFromHolderBalance(tx, {
              type: simType,
              holderUserId: actor.id,
              serial: simSerial,
              actor,
              refType: "coa_evidence_client",
              refId: row.id,
              note: `${metric.label} · ${resolvedVariantKey}`,
            });
            stockUnitIds.push(bound.id);
            simSerial = bound.serial;
          }
        }

        if (stockUnitIds.length > 0) {
          const units = await tx.stockUnit.findMany({
            where: { id: { in: stockUnitIds } },
            include: { type: true },
          });
          if (resolvedVariantKey === "sim") {
            if (!units.some((u) => u.type.key === "sim_4g")) {
              throw errors.badRequest("SIM serial could not be bound from stock");
            }
          } else if (client.manualSerial) {
            // Manual router still must consume a SIM from the holder's qty pool.
            if (!units.some((u) => u.type.key === "sim_4g")) {
              throw errors.badRequest(
                "4G SIM serial could not be bound from your stock",
              );
            }
          } else {
            assertUnitSetMatchesVariant(units, resolvedVariantKey!);
          }
          const sim = units.find((u) => u.type.key === "sim_4g");
          const router = units.find(
            (u) =>
              u.type.key === "router" || u.type.key.startsWith("router_"),
          );
          await tx.coaEvidenceClient.update({
            where: { id: row.id },
            data: {
              simNumber: sim?.serial ?? (simSerial || row.simNumber),
              stockUnitIds,
              data: {
                ...((client.data as Record<string, unknown> | null) ?? {}),
                ...(router ? { routerSerial: router.serial } : {}),
                ...(sim && resolvedVariantKey !== "sim"
                  ? { fourGNumber: sim.serial }
                  : {}),
              } as Prisma.InputJsonValue,
            },
          });
          const toConsume = units
            .filter((u) => u.status !== "sold")
            .map((u) => u.id);
          if (toConsume.length > 0) {
            await consumeUnits(tx, {
              unitIds: toConsume,
              actor,
              refType: "coa_evidence_client",
              refId: row.id,
              requiredHolderId: actor.id,
              note: `${metric.label} · ${resolvedVariantKey}`,
            });
          }
        }
      }

      if (metric.key === "smartphone_installments") {
        const stockUnitIds = [...client.stockUnitIds];
        const units = await tx.stockUnit.findMany({
          where: { id: { in: stockUnitIds } },
          include: { type: true },
        });
        if (units.length !== 1 || units[0]?.type.key !== "smartphone") {
          throw errors.badRequest(
            "Pick exactly one smartphone from your on-hand stock",
          );
        }
        const phone = units[0]!;
        const attrs =
          phone.attributes &&
          typeof phone.attributes === "object" &&
          !Array.isArray(phone.attributes)
            ? (phone.attributes as Record<string, unknown>)
            : {};
        await tx.coaEvidenceClient.update({
          where: { id: row.id },
          data: {
            stockUnitIds,
            data: {
              ...((client.data as Record<string, unknown> | null) ?? {}),
              smartphoneSerial: phone.serial,
              brand:
                typeof attrs.brand === "string" ? attrs.brand : undefined,
              model:
                typeof attrs.model === "string" ? attrs.model : undefined,
            } as Prisma.InputJsonValue,
          },
        });
        if (phone.status !== "sold") {
          await consumeUnits(tx, {
            unitIds: [phone.id],
            actor,
            refType: "coa_evidence_client",
            refId: row.id,
            requiredHolderId: actor.id,
            note: `${metric.label} · instalment`,
          });
        }
      }
    }

    return created.id;
  });

  const entry = await prisma.coaPerformanceEntry.findUniqueOrThrow({
    where: { id: entryId },
    include: {
      metric: {
        select: { key: true, label: true, evidenceType: true },
      },
      clientRows: { orderBy: { createdAt: "desc" } },
      files: true,
      _count: { select: { clientRows: true, files: true } },
    },
  });

  return toPublicEntry(entry);
}

/** Upload a GPS map screenshot used by HBB/OBB logging. */
export async function uploadGpsPhoto(
  file: {
    buffer: Buffer;
    originalname: string;
    mimetype: string;
    size: number;
  },
  actor: AuthUser,
) {
  if (!canUploadEvidence(actor.role)) throw errors.forbidden();
  if (!ALLOWED_EVIDENCE_TYPES.has(file.mimetype)) {
    throw errors.badRequest("Only JPEG, PNG, or WebP images are allowed");
  }
  if (file.size > MAX_EVIDENCE_BYTES) {
    throw errors.badRequest("File must be 10 MB or smaller");
  }

  const uploaded = await uploadObject({
    prefix: "coa-gps",
    uploaderUserId: actor.id,
    fileName: file.originalname || "gps.jpg",
    contentType: file.mimetype,
    body: file.buffer,
  });

  return {
    storageKey: uploaded.storageKey,
    contentType: uploaded.contentType,
    sizeBytes: uploaded.sizeBytes,
  };
}

const ALLOWED_CLIENT_DOC_TYPES = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

/** Upload a client document (e.g. National ID scan, signed agreement) for variant logging. */
export async function uploadClientDocument(
  file: {
    buffer: Buffer;
    originalname: string;
    mimetype: string;
    size: number;
  },
  actor: AuthUser,
) {
  if (!canUploadEvidence(actor.role)) throw errors.forbidden();
  if (!ALLOWED_CLIENT_DOC_TYPES.has(file.mimetype)) {
    throw errors.badRequest("Only PDF, JPEG, PNG, or WebP files are allowed");
  }
  if (file.size > MAX_EVIDENCE_BYTES) {
    throw errors.badRequest("File must be 10 MB or smaller");
  }

  const uploaded = await uploadObject({
    prefix: "coa-client-docs",
    uploaderUserId: actor.id,
    fileName: file.originalname || "document.pdf",
    contentType: file.mimetype,
    body: file.buffer,
  });

  return {
    storageKey: uploaded.storageKey,
    originalName: file.originalname || "document.pdf",
    contentType: uploaded.contentType,
    sizeBytes: uploaded.sizeBytes,
  };
}

/** Short-lived URL for a client document stored by storage key on a client row. */
export async function getClientDocumentViewUrl(
  storageKey: string,
  actor: AuthUser,
) {
  if (
    !canUploadEvidence(actor.role) &&
    actor.role !== "MD_VIEWER"
  ) {
    throw errors.forbidden();
  }
  const key = storageKey.trim();
  if (!key || !key.startsWith("coa-client-docs/")) {
    throw errors.badRequest("Invalid document key");
  }
  // Field roles may only open docs they uploaded (key embeds uploader id after prefix).
  if (
    actor.role === "COMMUNITY_OPPORTUNITY_ASSOCIATE" ||
    actor.role === "TERRITORY_COORDINATOR"
  ) {
    const parts = key.split("/");
    const uploaderId = parts[1];
    if (uploaderId !== actor.id) throw errors.forbidden();
  }
  const url = await getSignedObjectUrl(key, 15 * 60);
  return { storageKey: key, url };
}

/** Short-lived URL for a GPS photo stored on a client row. */
export async function getGpsPhotoViewUrl(clientId: string, actor: AuthUser) {
  if (!canActAsCoa(actor.role) && actor.role !== "OPERATIONS_MANAGER" && actor.role !== "MD_VIEWER") {
    throw errors.forbidden();
  }

  const client = await prisma.coaEvidenceClient.findUnique({
    where: { id: clientId },
    include: {
      entry: { select: { coaUserId: true } },
    },
  });
  if (!client?.gpsPhotoKey) throw errors.notFound("GPS photo not found");

  if (
    actor.role === "COMMUNITY_OPPORTUNITY_ASSOCIATE" &&
    client.entry.coaUserId !== actor.id
  ) {
    throw errors.forbidden();
  }

  const url = await getSignedObjectUrl(client.gpsPhotoKey, 15 * 60);
  return { id: client.id, url, storageKey: client.gpsPhotoKey };
}

/**
 * COA completes an incomplete BK (or similar) client row — typically by adding
 * the bank account number. Flips completionStatus when accountRef is set.
 */
export async function updateEvidenceClient(
  clientId: string,
  input: UpdateEvidenceClientInput,
  actor: AuthUser,
) {
  if (!canActAsCoa(actor.role)) throw errors.forbidden();

  const row = await prisma.coaEvidenceClient.findUnique({
    where: { id: clientId },
    include: {
      entry: { include: { metric: { select: { key: true } } } },
    },
  });
  if (!row) throw errors.notFound("Client row not found");
  if (row.entry.coaUserId !== actor.id && actor.role !== "ADMIN") {
    throw errors.forbidden();
  }

  const metricKey = row.entry.metric.key;
  const nextAccountRef =
    input.accountRef !== undefined
      ? blankToNull(input.accountRef)
      : row.accountRef;
  const nextEmail =
    input.email !== undefined ? blankToNull(input.email) : row.email;
  const nextPhone =
    input.phone !== undefined ? blankToNull(input.phone) : row.phone;
  let nextNid =
    input.nidNumber !== undefined
      ? blankToNull(input.nidNumber)
      : row.nidNumber;
  if (nextNid) nextNid = normalizeNidDigits(nextNid);

  if (metricKey === "bk_accounts" && input.nidNumber !== undefined) {
    if (!nextNid || nextNid.length !== 16) {
      throw errors.badRequest("National ID must be exactly 16 digits");
    }
  }

  const existingData =
    row.data && typeof row.data === "object" && !Array.isArray(row.data)
      ? { ...(row.data as Record<string, unknown>) }
      : {};
  const geoTouched =
    input.province !== undefined ||
    input.district !== undefined ||
    input.sector !== undefined ||
    input.cell !== undefined;
  if (geoTouched) {
    if (input.province !== undefined) {
      existingData.province = blankToNull(input.province);
    }
    if (input.district !== undefined) {
      existingData.district = blankToNull(input.district);
    }
    if (input.sector !== undefined) {
      existingData.sector = blankToNull(input.sector);
    }
    if (input.cell !== undefined) {
      existingData.cell = blankToNull(input.cell);
    }
  }

  const completionStatus =
    metricKey === "bk_accounts"
      ? nextAccountRef
        ? "complete"
        : "incomplete"
      : row.completionStatus;

  if (nextAccountRef && nextAccountRef !== row.accountRef) {
    await assertAccountRefAvailable(nextAccountRef, clientId);
  }

  const updated = await prisma.coaEvidenceClient.update({
    where: { id: clientId },
    data: {
      accountRef: nextAccountRef,
      email: nextEmail,
      phone: nextPhone,
      nidNumber: nextNid,
      ...(geoTouched
        ? { data: existingData as Prisma.InputJsonValue }
        : {}),
      completionStatus,
    },
  });

  return {
    id: updated.id,
    fullName: updated.fullName,
    phone: updated.phone ?? undefined,
    email: updated.email ?? undefined,
    nidNumber: updated.nidNumber ?? undefined,
    accountRef: updated.accountRef ?? undefined,
    completionStatus: updated.completionStatus,
    data:
      updated.data &&
      typeof updated.data === "object" &&
      !Array.isArray(updated.data)
        ? (updated.data as Record<string, unknown>)
        : undefined,
  };
}

/**
 * Convert a legacy file-only smartphone entry into a structured client row
 * by attaching name/phone and consuming one on-hand smartphone from the COA.
 */
export async function enrichLegacyEvidence(
  entryId: string,
  input: EnrichLegacyEvidenceInput,
  actor: AuthUser,
) {
  if (!canActAsCoa(actor.role)) throw errors.forbidden();

  const entry = await prisma.coaPerformanceEntry.findUnique({
    where: { id: entryId },
    include: {
      metric: { select: { key: true, label: true } },
      clientRows: { select: { id: true }, take: 1 },
      files: { select: { id: true }, take: 1 },
    },
  });
  if (!entry) throw errors.notFound("Evidence entry not found");
  if (entry.coaUserId !== actor.id && actor.role !== "ADMIN") {
    throw errors.forbidden();
  }
  if (entry.metric.key !== "smartphone_installments") {
    throw errors.badRequest(
      "Only legacy smartphone evidence can be enriched this way",
    );
  }
  if (entry.clientRows.length > 0) {
    throw errors.badRequest("This entry already has client details");
  }
  if (entry.files.length === 0) {
    throw errors.badRequest("No legacy file evidence found on this entry");
  }

  const holderUserId = entry.coaUserId;
  const fullName = input.fullName.trim();
  const phone = input.phone.trim();

  const entryAfter = await prisma.$transaction(async (tx) => {
    const unit = await tx.stockUnit.findUnique({
      where: { id: input.stockUnitId },
      include: { type: true },
    });
    if (!unit || unit.type.key !== "smartphone") {
      throw errors.badRequest("Pick a smartphone from the COA's on-hand stock");
    }
    if (unit.status !== "with_holder" || unit.holderUserId !== holderUserId) {
      throw errors.badRequest(
        "That smartphone is not currently held by the COA who logged this evidence",
      );
    }

    const attrs =
      unit.attributes &&
      typeof unit.attributes === "object" &&
      !Array.isArray(unit.attributes)
        ? (unit.attributes as Record<string, unknown>)
        : {};

    const row = await tx.coaEvidenceClient.create({
      data: {
        entryId: entry.id,
        fullName,
        phone,
        stockUnitIds: [unit.id],
        completionStatus: "complete",
        data: {
          smartphoneSerial: unit.serial,
          brand: typeof attrs.brand === "string" ? attrs.brand : undefined,
          model: typeof attrs.model === "string" ? attrs.model : undefined,
          enrichedFromLegacyFile: true,
        } as Prisma.InputJsonValue,
      },
    });

    await consumeUnits(tx, {
      unitIds: [unit.id],
      actor,
      refType: "coa_evidence_client",
      refId: row.id,
      requiredHolderId: holderUserId,
      note: `${entry.metric.label} · legacy enrich`,
    });

    return entry.id;
  });

  const refreshed = await prisma.coaPerformanceEntry.findUniqueOrThrow({
    where: { id: entryAfter },
    include: {
      metric: {
        select: { key: true, label: true, evidenceType: true },
      },
      clientRows: { orderBy: { createdAt: "desc" } },
      files: true,
      _count: { select: { clientRows: true, files: true } },
    },
  });

  return toPublicEntry(refreshed);
}

type AdminEvidenceListResult = {
  month: string;
  kind: "clients" | "applicants" | "recruits" | "files";
  data: Array<{
    id: string;
    fullName: string;
    phone?: string;
    email?: string;
    nidNumber?: string;
    accountRef?: string;
    simNumber?: string;
    variantKey?: string;
    completionStatus: string;
    createdAt: string;
    metricKey: string;
    metricLabel: string;
    month: string;
    coa: {
      id: string;
      name: string;
      email: string;
      workingDistrict?: string;
    };
    district?: string;
    contractStorageKeys: string[];
    data?: Record<string, unknown>;
  }>;
  meta: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
};

async function listEzinsureApplicantsAsEvidence(
  period: string,
  query: AdminEvidenceQuery,
  search: string | undefined,
): Promise<AdminEvidenceListResult> {
  const where: Prisma.PartnerApplicantWhereInput = {
    partnerKey: PARTNER_EZINSURE,
    month: period,
    ...(query.coaUserId ? { loggedByUserId: query.coaUserId } : {}),
    ...(search
      ? {
          OR: [
            { fullName: { contains: search, mode: "insensitive" } },
            { phone: { contains: search, mode: "insensitive" } },
            { email: { contains: search, mode: "insensitive" } },
            { nidNumber: { contains: search, mode: "insensitive" } },
            { district: { contains: search, mode: "insensitive" } },
          ],
        }
      : {}),
  };

  const [total, rows] = await Promise.all([
    prisma.partnerApplicant.count({ where }),
    prisma.partnerApplicant.findMany({
      where,
      include: {
        loggedBy: {
          select: {
            id: true,
            name: true,
            email: true,
            workingDistrict: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
  ]);

  return {
    month: period,
    kind: "applicants",
    data: rows.map((row) => ({
      id: row.id,
      fullName: row.fullName,
      phone: row.phone ?? undefined,
      email: row.email ?? undefined,
      nidNumber: row.nidNumber ?? undefined,
      accountRef: row.externalRef ?? undefined,
      completionStatus:
        row.verificationStatus === "verified" ? "complete" : "incomplete",
      createdAt: row.createdAt.toISOString(),
      metricKey: "ezinsure_agents_applied",
      metricLabel: "Ezinsure agents applied",
      month: row.month,
      coa: {
        id: row.loggedBy.id,
        name: row.loggedBy.name,
        email: row.loggedBy.email,
        workingDistrict: row.loggedBy.workingDistrict ?? undefined,
      },
      district: row.district ?? undefined,
      contractStorageKeys: [],
      data: { verificationStatus: row.verificationStatus },
    })),
    meta: {
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.pageSize),
    },
  };
}

async function listIremboRecruitsAsEvidence(
  period: string,
  query: AdminEvidenceQuery,
  search: string | undefined,
): Promise<AdminEvidenceListResult> {
  const { start, end } = monthBounds(period);
  const where: Prisma.AgentWhereInput = {
    recruitedByUserId: query.coaUserId
      ? query.coaUserId
      : { not: null },
    createdAt: { gte: start, lt: end },
    ...(search
      ? {
          OR: [
            { name: { contains: search, mode: "insensitive" } },
            { phone: { contains: search, mode: "insensitive" } },
            { email: { contains: search, mode: "insensitive" } },
            { code: { contains: search, mode: "insensitive" } },
            { geoDistrict: { contains: search, mode: "insensitive" } },
          ],
        }
      : {}),
  };

  const [total, rows] = await Promise.all([
    prisma.agent.count({ where }),
    prisma.agent.findMany({
      where,
      include: {
        recruitedBy: {
          select: {
            id: true,
            name: true,
            email: true,
            workingDistrict: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
  ]);

  return {
    month: period,
    kind: "recruits",
    data: rows.map((row) => ({
      id: row.id,
      fullName: row.name,
      phone: row.phone,
      email: row.email ?? undefined,
      accountRef: row.code,
      completionStatus: "complete",
      createdAt: row.createdAt.toISOString(),
      metricKey: "irembo_agents_applied",
      metricLabel: "Irembo agents applied",
      month: period,
      coa: {
        id: row.recruitedBy?.id ?? "",
        name: row.recruitedBy?.name ?? "—",
        email: row.recruitedBy?.email ?? "",
        workingDistrict: row.recruitedBy?.workingDistrict ?? undefined,
      },
      district: row.geoDistrict,
      contractStorageKeys: [],
      data: { status: row.status },
    })),
    meta: {
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.pageSize),
    },
  };
}

async function listMetricFilesAsEvidence(
  period: string,
  metric: { key: string; label: string },
  query: AdminEvidenceQuery,
  search: string | undefined,
): Promise<AdminEvidenceListResult> {
  const where: Prisma.CoaEvidenceFileWhereInput = {
    entry: {
      month: period,
      metric: { key: metric.key },
      ...(query.coaUserId ? { coaUserId: query.coaUserId } : {}),
    },
    ...(search
      ? {
          OR: [
            { originalName: { contains: search, mode: "insensitive" } },
            { contentType: { contains: search, mode: "insensitive" } },
          ],
        }
      : {}),
  };

  const [total, rows] = await Promise.all([
    prisma.coaEvidenceFile.count({ where }),
    prisma.coaEvidenceFile.findMany({
      where,
      include: {
        entry: {
          include: {
            coa: {
              select: {
                id: true,
                name: true,
                email: true,
                workingDistrict: true,
              },
            },
            metric: { select: { key: true, label: true } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
  ]);

  return {
    month: period,
    kind: "files",
    data: rows.map((row) => ({
      id: row.id,
      fullName: row.originalName,
      accountRef: row.contentType,
      completionStatus: "complete",
      createdAt: row.createdAt.toISOString(),
      metricKey: row.entry.metric.key,
      metricLabel: row.entry.metric.label,
      month: row.entry.month,
      coa: {
        id: row.entry.coa.id,
        name: row.entry.coa.name,
        email: row.entry.coa.email,
        workingDistrict: row.entry.coa.workingDistrict ?? undefined,
      },
      contractStorageKeys: [row.storageKey],
      data: { storageKey: row.storageKey, sizeBytes: row.sizeBytes },
    })),
    meta: {
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.pageSize),
    },
  };
}

export async function listAdminEvidence(
  viewer: AuthUser,
  query: AdminEvidenceQuery,
): Promise<AdminEvidenceListResult> {
  assertHoStaff(viewer);

  const period =
    query.month && /^\d{4}-\d{2}$/.test(query.month)
      ? query.month
      : currentUtcMonth();
  const search = query.search?.trim();

  // Ezinsure applicants live on PartnerApplicant (progress counts that table).
  if (query.metricKey === "ezinsure_agents_applied") {
    return listEzinsureApplicantsAsEvidence(period, query, search);
  }

  // Irembo recruits are Agent rows linked by recruitedByUserId + createdAt.
  if (query.metricKey === "irembo_agents_applied") {
    return listIremboRecruitsAsEvidence(period, query, search);
  }

  const metric = query.metricKey
    ? await prisma.coaMetric.findFirst({
        where: { key: query.metricKey },
        select: { key: true, label: true, evidenceType: true },
      })
    : null;

  // File-upload metrics: surface uploaded files rather than empty client tables.
  if (metric?.evidenceType === "file_upload") {
    return listMetricFilesAsEvidence(period, metric, query, search);
  }

  const where: Prisma.CoaEvidenceClientWhereInput = {
    entry: {
      month: period,
      ...(query.coaUserId ? { coaUserId: query.coaUserId } : {}),
      ...(query.metricKey ? { metric: { key: query.metricKey } } : {}),
      ...(query.district
        ? {
            coa: {
              workingDistrict: {
                equals: query.district,
                mode: "insensitive",
              },
            },
          }
        : {}),
    },
    ...(query.variantKey ? { variantKey: query.variantKey } : {}),
    ...(query.completionStatus
      ? { completionStatus: query.completionStatus }
      : {}),
    ...(search
      ? {
          OR: [
            { fullName: { contains: search, mode: "insensitive" } },
            { phone: { contains: search, mode: "insensitive" } },
            { email: { contains: search, mode: "insensitive" } },
            { nidNumber: { contains: search, mode: "insensitive" } },
            { accountRef: { contains: search, mode: "insensitive" } },
            { simNumber: { contains: search, mode: "insensitive" } },
          ],
        }
      : {}),
  };

  const [total, rows] = await Promise.all([
    prisma.coaEvidenceClient.count({ where }),
    prisma.coaEvidenceClient.findMany({
      where,
      include: {
        entry: {
          include: {
            metric: { select: { key: true, label: true } },
            coa: {
              select: {
                id: true,
                name: true,
                email: true,
                workingDistrict: true,
              },
            },
          },
        },
      },
      orderBy: [{ createdAt: "desc" }],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
  ]);

  return {
    month: period,
    kind: "clients" as const,
    data: rows.map((row) => {
      const data =
        row.data && typeof row.data === "object" && !Array.isArray(row.data)
          ? (row.data as Record<string, unknown>)
          : undefined;
      const contractKeys: string[] = [];
      if (data) {
        for (const key of [
          "clientSignedAgreement",
          "routerContract",
          "nationalIdDocument",
        ]) {
          const meta = data[key];
          if (
            meta &&
            typeof meta === "object" &&
            "storageKey" in meta &&
            typeof (meta as { storageKey: unknown }).storageKey === "string"
          ) {
            contractKeys.push(
              String((meta as { storageKey: string }).storageKey),
            );
          }
        }
      }
      return {
        id: row.id,
        fullName: row.fullName,
        phone: row.phone ?? undefined,
        email: row.email ?? undefined,
        nidNumber: row.nidNumber ?? undefined,
        accountRef: row.accountRef ?? undefined,
        simNumber: row.simNumber ?? undefined,
        variantKey: row.variantKey ?? undefined,
        completionStatus: row.completionStatus,
        createdAt: row.createdAt.toISOString(),
        metricKey: row.entry.metric.key,
        metricLabel: row.entry.metric.label,
        month: row.entry.month,
        coa: {
          id: row.entry.coa.id,
          name: row.entry.coa.name,
          email: row.entry.coa.email,
          workingDistrict: row.entry.coa.workingDistrict ?? undefined,
        },
        district:
          typeof data?.district === "string" ? data.district : undefined,
        contractStorageKeys: contractKeys,
        data,
      };
    }),
    meta: {
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.pageSize),
    },
  };
}

export function adminEvidenceToCsv(
  rows: Awaited<ReturnType<typeof listAdminEvidence>>["data"],
): string {
  const header = [
    "clientName",
    "clientPhone",
    "fourGServiceNumber",
    "email",
    "nidNumber",
    "accountRef",
    "simSerial",
    "completionStatus",
    "metric",
    "variant",
    "coaName",
    "coaEmail",
    "coaDistrict",
    "clientDistrict",
    "month",
    "createdAt",
    "contractKeys",
  ].join(",");

  const lines = rows.map((row) => {
    const fourGServiceNumber =
      row.data &&
      typeof row.data.fourGServiceNumber === "string"
        ? row.data.fourGServiceNumber
        : undefined;
    return [
      csvEscape(row.fullName),
      csvEscapeId(row.phone),
      csvEscapeId(fourGServiceNumber),
      csvEscape(row.email),
      // Force text so Excel does not round 16-digit NIDs (trailing 0).
      csvEscapeId(row.nidNumber),
      csvEscapeId(row.accountRef),
      csvEscapeId(row.simNumber),
      csvEscape(row.completionStatus),
      csvEscape(row.metricLabel),
      csvEscape(row.variantKey),
      csvEscape(row.coa.name),
      csvEscape(row.coa.email),
      csvEscape(row.coa.workingDistrict),
      csvEscape(row.district),
      csvEscape(row.month),
      csvEscape(row.createdAt),
      csvEscape(row.contractStorageKeys.join("|")),
    ].join(",");
  });

  return `${header}\n${lines.join("\n")}\n`;
}

export async function deleteEntry(entryId: string, actor: AuthUser) {
  if (!canActAsCoa(actor.role)) throw errors.forbidden();

  const entry = await prisma.coaPerformanceEntry.findUnique({
    where: { id: entryId },
    include: { clientRows: { select: { id: true } } },
  });
  if (!entry) throw errors.notFound("Entry not found");
  if (entry.coaUserId !== actor.id && actor.role !== "ADMIN") {
    throw errors.forbidden();
  }

  await prisma.$transaction(async (tx) => {
    for (const client of entry.clientRows) {
      await restoreUnitsForRef(tx, {
        refType: "coa_evidence_client",
        refId: client.id,
        actor,
        note: "Stock restored after performance entry delete",
      });
    }
    await tx.partnerApplicant.deleteMany({ where: { entryId } });
    await tx.coaPerformanceEntry.delete({ where: { id: entryId } });
  });
  return { deleted: true };
}

export async function deleteClientRow(clientId: string, actor: AuthUser) {
  if (!canActAsCoa(actor.role)) throw errors.forbidden();

  const row = await prisma.coaEvidenceClient.findUnique({
    where: { id: clientId },
    include: { entry: true },
  });
  if (!row) throw errors.notFound("Client row not found");
  if (row.entry.coaUserId !== actor.id && actor.role !== "ADMIN") {
    throw errors.forbidden();
  }

  await prisma.$transaction(async (tx) => {
    await restoreUnitsForRef(tx, {
      refType: "coa_evidence_client",
      refId: row.id,
      actor,
      note: "Stock restored after client row delete",
    });
    await tx.partnerApplicant.deleteMany({ where: { clientRowId: clientId } });
    await tx.coaEvidenceClient.delete({ where: { id: clientId } });
  });
  return { deleted: true };
}

export async function attachEvidenceFile(
  input: {
    metricKey: string;
    month: string;
    notes?: string;
    file: {
      buffer: Buffer;
      originalname: string;
      mimetype: string;
      size: number;
    };
  },
  actor: AuthUser,
) {
  if (!canActAsCoa(actor.role)) throw errors.forbidden();

  const metric = await prisma.coaMetric.findUnique({
    where: { key: input.metricKey },
  });
  if (!metric || !metric.enabled) {
    throw errors.badRequest("Metric is unavailable");
  }
  if (metric.evidenceType !== "file_upload") {
    throw errors.badRequest("This metric does not accept file evidence");
  }
  if (!ALLOWED_EVIDENCE_TYPES.has(input.file.mimetype)) {
    throw errors.badRequest("Only PDF or image files (JPEG, PNG, WebP) are allowed");
  }
  if (input.file.size > MAX_EVIDENCE_BYTES) {
    throw errors.badRequest("File must be ≤ 10 MB");
  }

  const uploaded = await uploadCoaEvidenceFile({
    uploaderUserId: actor.id,
    fileName: input.file.originalname || "evidence.pdf",
    contentType: input.file.mimetype,
    body: input.file.buffer,
  });

  const entry = await prisma.coaPerformanceEntry.create({
    data: {
      metricId: metric.id,
      coaUserId: actor.id,
      month: input.month,
      notes: input.notes?.trim() || null,
      files: {
        create: {
          storageKey: uploaded.storageKey,
          originalName: input.file.originalname || "evidence.pdf",
          contentType: uploaded.contentType,
          sizeBytes: uploaded.sizeBytes,
        },
      },
    },
    include: {
      metric: {
        select: { key: true, label: true, evidenceType: true },
      },
      clientRows: true,
      files: { orderBy: { createdAt: "desc" } },
      _count: { select: { clientRows: true, files: true } },
    },
  });

  return toPublicEntry(entry);
}

export async function getEvidenceFileViewUrl(fileId: string, actor: AuthUser) {
  const file = await prisma.coaEvidenceFile.findUnique({
    where: { id: fileId },
    include: { entry: true },
  });
  if (!file) throw errors.notFound("File not found");

  const isNational =
    actor.role === "ADMIN" ||
    actor.role === "OPERATIONS_MANAGER" ||
    actor.role === "MD_VIEWER";
  const isOwner =
    canActAsCoa(actor.role) && file.entry.coaUserId === actor.id;
  if (!isNational && !isOwner) throw errors.forbidden();

  const url = await getSignedObjectUrl(file.storageKey, 900, {
    fileName: file.originalName,
    contentType: file.contentType,
    disposition: "inline",
  });
  return {
    id: file.id,
    url,
    originalName: file.originalName,
    contentType: file.contentType,
    sizeBytes: file.sizeBytes,
    expiresInSeconds: 900,
  };
}

export async function deleteEvidenceFile(fileId: string, actor: AuthUser) {
  if (!canActAsCoa(actor.role)) throw errors.forbidden();

  const file = await prisma.coaEvidenceFile.findUnique({
    where: { id: fileId },
    include: { entry: true },
  });
  if (!file) throw errors.notFound("File not found");
  if (file.entry.coaUserId !== actor.id && actor.role !== "ADMIN") {
    throw errors.forbidden();
  }

  const entryId = file.entryId;
  await prisma.coaEvidenceFile.delete({ where: { id: fileId } });

  const remaining = await prisma.coaEvidenceFile.count({ where: { entryId } });
  const clients = await prisma.coaEvidenceClient.count({ where: { entryId } });
  if (remaining === 0 && clients === 0) {
    await prisma.coaPerformanceEntry.delete({ where: { id: entryId } });
  }

  return { deleted: true };
}
