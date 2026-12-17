import { Prisma } from "@prisma/client";
import { writeAuditLog } from "../../lib/audit.js";
import { AppError, errors } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { prisma } from "../../lib/prisma.js";
import { isIremboPartner } from "../../lib/roles.js";
import { isNationalReader } from "../../lib/tc-scope.js";
import type { AuthUser } from "../../types/express.js";
import {
  DEFAULT_AGENT_SERVICES,
  maskNidFromPhone,
  toPublicAgent,
  statusFromApi,
  type PublicAgent,
} from "./agents.mapper.js";
import { csvEscape, csvEscapeId } from "../../lib/csv.js";
import { decryptNid, encryptNid } from "../../lib/nid-crypto.js";
import type {
  AgentExportQuery,
  AgentInput,
  AgentListQuery,
  PerformanceReportQuery,
  PipelineActionInput,
} from "./agents.schemas.js";
import { createUser } from "../users/users.service.js";
import {
  attendanceRatesForAgents,
  attendanceSummaryForAgent,
} from "../training/training.service.js";
import { hidesLocationEvidence, redactVisitEvidence } from "../../lib/privacy.js";

/** Roles that may see / export the full National ID. */
function canViewFullNid(
  viewer: AuthUser,
  agent?: { tcUserId: string | null; recruitedByUserId: string | null; id?: string },
): boolean {
  if (
    viewer.role === "ADMIN" ||
    viewer.role === "OPERATIONS_MANAGER" ||
    viewer.role === "MD_VIEWER"
  ) {
    return true;
  }
  if (viewer.role === "IREMBO_PARTNER") return true;
  if (!agent) return false;
  if (viewer.role === "TERRITORY_COORDINATOR" && agent.tcUserId === viewer.id) {
    return true;
  }
  if (
    viewer.role === "COMMUNITY_OPPORTUNITY_ASSOCIATE" &&
    agent.recruitedByUserId === viewer.id
  ) {
    return true;
  }
  if (viewer.role === "AGENT" && viewer.agentId && viewer.agentId === agent.id) {
    return true;
  }
  return false;
}

/** NID fields for PublicAgent when the viewer is allowed to see identity. */
function nidExtrasForViewer(
  agent: {
    nidCiphertext: string | null;
    tcUserId: string | null;
    recruitedByUserId: string | null;
    id: string;
  },
  viewer: AuthUser,
): { nidNumber?: string; nidFullAvailable?: boolean } {
  if (!canViewFullNid(viewer, agent)) return {};
  const full = decryptNid(agent.nidCiphertext) ?? undefined;
  return {
    nidNumber: full,
    nidFullAvailable: Boolean(full),
  };
}

const AGENT_EXPORT_MAX_ROWS = 10_000;

function parseYmdStart(ymd: string): Date {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, d!, 0, 0, 0, 0));
}

/** Exclusive end = start of the day after `ymd`. */
function parseYmdEndExclusive(ymd: string): Date {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + 1, 0, 0, 0, 0));
}

function buildAgentWhere(
  query: {
    search?: string;
    province?: string;
    district?: string;
    status?: AgentListQuery["status"];
    compliance?: AgentListQuery["compliance"];
    tcUserId?: string;
    unassigned?: boolean;
    reviewStatus?: AgentListQuery["reviewStatus"];
    portalAccount?: AgentListQuery["portalAccount"];
    createdFrom?: string;
    createdTo?: string;
  },
  viewer: AuthUser,
): Prisma.AgentWhereInput | null {
  const where: Prisma.AgentWhereInput = {};

  if (viewer.role === "TERRITORY_COORDINATOR") {
    where.tcUserId = viewer.id;
  } else if (viewer.role === "COMMUNITY_OPPORTUNITY_ASSOCIATE") {
    where.recruitedByUserId = viewer.id;
  } else if (!isNationalReader(viewer.role) && viewer.role !== "ADMIN") {
    return null;
  }

  if (query.tcUserId) where.tcUserId = query.tcUserId;
  if (query.unassigned === true) where.tcUserId = null;
  if (query.province) where.geoProvince = query.province;
  if (query.district) where.geoDistrict = query.district;
  if (query.status) where.status = statusFromApi(query.status);
  if (query.compliance) where.compliance = query.compliance;
  if (query.reviewStatus) where.reviewStatus = query.reviewStatus;
  // Portal-login state is only meaningful (and only visible) to user managers.
  if (query.portalAccount && canSeePortalState(viewer)) {
    where.portalUsers =
      query.portalAccount === "none" ? { none: {} } : { some: {} };
  }
  if (query.search) {
    where.OR = [
      { name: { contains: query.search, mode: "insensitive" } },
      { code: { contains: query.search, mode: "insensitive" } },
      { phone: { contains: query.search, mode: "insensitive" } },
      { geoDistrict: { contains: query.search, mode: "insensitive" } },
      { geoSector: { contains: query.search, mode: "insensitive" } },
    ];
  }

  if (query.createdFrom || query.createdTo) {
    where.createdAt = {
      ...(query.createdFrom
        ? { gte: parseYmdStart(query.createdFrom) }
        : {}),
      ...(query.createdTo
        ? { lt: parseYmdEndExclusive(query.createdTo) }
        : {}),
    };
  }

  return where;
}

/** Admin / Ops manage portal logins, so only they see who has one. */
function canSeePortalState(viewer: AuthUser): boolean {
  return viewer.role === "ADMIN" || viewer.role === "OPERATIONS_MANAGER";
}

function canManageAgents(role: AuthUser["role"]): boolean {
  return role === "ADMIN";
}

function canCreateNetworkMember(role: AuthUser["role"]): boolean {
  return (
    role === "ADMIN" ||
    role === "TERRITORY_COORDINATOR" ||
    role === "COMMUNITY_OPPORTUNITY_ASSOCIATE"
  );
}

function assertCanViewAgent(
  agent: { tcUserId: string | null; recruitedByUserId: string | null },
  viewer: AuthUser,
): void {
  if (isNationalReader(viewer.role) || viewer.role === "ADMIN") return;
  if (
    viewer.role === "TERRITORY_COORDINATOR" &&
    agent.tcUserId === viewer.id
  ) {
    return;
  }
  if (
    viewer.role === "COMMUNITY_OPPORTUNITY_ASSOCIATE" &&
    agent.recruitedByUserId === viewer.id
  ) {
    return;
  }
  // COA may browse the national list lightly for Phase 1+; restrict to own recruits for writes.
  if (viewer.role === "COMMUNITY_OPPORTUNITY_ASSOCIATE") return;
  throw errors.forbidden();
}

async function assertActiveTc(tcUserId: string): Promise<void> {
  const tc = await prisma.user.findFirst({
    where: {
      id: tcUserId,
      role: "TERRITORY_COORDINATOR",
      status: "active",
    },
  });
  if (!tc) {
    throw errors.badRequest("Selected user is not an active territory coordinator");
  }
}

async function nextAgentCode(): Promise<string> {
  const latest = await prisma.agent.findMany({
    select: { code: true },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  let max = 0;
  for (const row of latest) {
    const match = /(\d+)$/.exec(row.code);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `AGT-NEW-${String(max + 1).padStart(3, "0")}`;
}

type AgentProfileFields = {
  age: number | null;
  gender: string | null;
  education: string | null;
  tin: string | null;
  businessType: string | null;
  venue: string | null;
  emergencyContactName: string | null;
  emergencyContactPhone: string | null;
  criminalRecordBillId: string | null;
  certificateStorageKey: string | null;
  hasPrinterScanner: boolean;
  hasComputer: boolean;
  officeType: AgentInput["officeType"] | null;
  building: string | null;
  geoVillage: string | null;
  nidMasked?: string;
  nidCiphertext?: string | null;
};

function profileFieldsFromInput(
  input: AgentInput,
  opts?: { requireNid?: boolean },
): AgentProfileFields {
  const digits = input.nidNumber?.replace(/\D/g, "") ?? "";
  const base: AgentProfileFields = {
    age: input.age ?? null,
    gender: input.gender?.trim() || null,
    education: input.education?.trim() || null,
    tin: input.tin?.trim() || null,
    businessType: input.businessType?.trim() || null,
    venue: input.venue?.trim() || null,
    emergencyContactName: input.emergencyContactName?.trim() || null,
    emergencyContactPhone: input.emergencyContactPhone?.trim() || null,
    criminalRecordBillId: input.criminalRecordBillId?.trim() || null,
    certificateStorageKey: input.certificateStorageKey?.trim() || null,
    hasPrinterScanner: input.hasPrinterScanner ?? false,
    hasComputer: input.hasComputer ?? false,
    officeType: input.officeType ?? null,
    building: input.building?.trim() || null,
    geoVillage: input.geo.village?.trim() || null,
  };

  if (digits) {
    return {
      ...base,
      nidMasked: `1********${digits.slice(-3)}`,
      nidCiphertext: encryptNid(digits),
    };
  }

  if (opts?.requireNid) {
    return {
      ...base,
      nidMasked: maskNidFromPhone(input.phone),
      nidCiphertext: null,
    };
  }

  // Edit without a new NID — leave mask/ciphertext unchanged.
  return base;
}

export async function getFilterOptions(viewer: AuthUser) {
  const where: Prisma.AgentWhereInput = {};
  if (viewer.role === "TERRITORY_COORDINATOR") {
    where.tcUserId = viewer.id;
  } else if (viewer.role === "COMMUNITY_OPPORTUNITY_ASSOCIATE") {
    where.recruitedByUserId = viewer.id;
  }

  const [agents, coordinators] = await Promise.all([
    prisma.agent.findMany({
      where,
      select: {
        geoProvince: true,
        geoDistrict: true,
        status: true,
      },
    }),
    prisma.user.findMany({
      where: { role: "TERRITORY_COORDINATOR", status: "active" },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
  ]);

  const provinces = [...new Set(agents.map((a) => a.geoProvince))].sort();
  const districts = [...new Set(agents.map((a) => a.geoDistrict))].sort();
  const statuses = [...new Set(agents.map((a) => a.status))].sort();

  return { provinces, districts, statuses, coordinators };
}

export async function listAgents(
  query: AgentListQuery,
  viewer: AuthUser,
): Promise<{
  data: PublicAgent[];
  meta: { page: number; pageSize: number; total: number; totalPages: number };
}> {
  const where = buildAgentWhere(query, viewer);
  if (!where) {
    return {
      data: [],
      meta: {
        page: query.page,
        pageSize: query.pageSize,
        total: 0,
        totalPages: 0,
      },
    };
  }

  const orderBy: Prisma.AgentOrderByWithRelationInput =
    query.sortBy === "lastVisit"
      ? { lastVisitAt: query.sortDir }
      : query.sortBy === "status"
        ? { status: query.sortDir }
        : { name: query.sortDir };

  const total = await prisma.agent.count({ where });
  const rows = await prisma.agent.findMany({
    where,
    include: {
      tcUser: { select: { name: true } },
      recruitedBy: { select: { name: true } },
      // Just enough to flag "has a login" (cheap, one row); only exposed to Admin/Ops.
      portalUsers: { select: { id: true }, take: 1 },
    },
    orderBy,
    skip: (query.page - 1) * query.pageSize,
    take: query.pageSize,
  });
  const showPortalState = canSeePortalState(viewer);

  return {
    data: rows.map((row) =>
      toPublicAgent(row, {
        tcName: row.tcUser?.name,
        recruitedByName: row.recruitedBy?.name,
        hideLocation: hidesLocationEvidence(viewer.role),
        hasPortalAccount: showPortalState
          ? row.portalUsers.length > 0
          : undefined,
        ...nidExtrasForViewer(row, viewer),
      }),
    ),
    meta: {
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.pageSize),
    },
  };
}

/**
 * CSV of the agent network, optionally filtered by registration dates.
 * Admin / Ops / Irembo partner. The export has no GPS columns, so it is safe
 * for partners.
 */
export async function exportAgentsCsv(
  query: AgentExportQuery,
  viewer: AuthUser,
): Promise<{ filename: string; csv: string; truncated: boolean }> {
  if (
    viewer.role !== "ADMIN" &&
    viewer.role !== "OPERATIONS_MANAGER" &&
    viewer.role !== "IREMBO_PARTNER"
  ) {
    throw errors.forbidden();
  }

  const where = buildAgentWhere(query, viewer) ?? {};
  const rows = await prisma.agent.findMany({
    where,
    include: {
      tcUser: { select: { name: true } },
      recruitedBy: { select: { name: true } },
    },
    orderBy: { createdAt: "desc" },
    take: AGENT_EXPORT_MAX_ROWS + 1,
  });

  const truncated = rows.length > AGENT_EXPORT_MAX_ROWS;
  const slice = truncated ? rows.slice(0, AGENT_EXPORT_MAX_ROWS) : rows;
  const omitClients = isIremboPartner(viewer.role);

  const header = [
    "code",
    "name",
    "phone",
    "email",
    "nidNumber",
    "nidVerified",
    "age",
    "gender",
    "education",
    "tin",
    "businessType",
    "venue",
    "building",
    "officeType",
    "emergencyContactName",
    "emergencyContactPhone",
    "criminalRecordBillId",
    "hasPrinterScanner",
    "hasComputer",
    "status",
    "reviewStatus",
    "province",
    "district",
    "sector",
    "cell",
    "village",
    "tcName",
    "recruitedByName",
    "compliance",
    ...(omitClients ? [] : ["clientsRegistered"]),
    "examScore",
    "iremboAccountCreatedAt",
    "createdAt",
  ].join(",");

  const lines = slice.map((row) => {
    const fullNid = decryptNid(row.nidCiphertext) ?? row.nidMasked;
    return [
      csvEscape(row.code),
      csvEscape(row.name),
      csvEscape(row.phone),
      csvEscape(row.email),
      csvEscapeId(fullNid),
      row.nidVerified ? "yes" : "no",
      row.age ?? "",
      csvEscape(row.gender),
      csvEscape(row.education),
      csvEscape(row.tin),
      csvEscape(row.businessType),
      csvEscape(row.venue),
      csvEscape(row.building),
      csvEscape(row.officeType),
      csvEscape(row.emergencyContactName),
      csvEscape(row.emergencyContactPhone),
      csvEscape(row.criminalRecordBillId),
      row.hasPrinterScanner ? "yes" : "no",
      row.hasComputer ? "yes" : "no",
      csvEscape(row.status),
      csvEscape(row.reviewStatus),
      csvEscape(row.geoProvince),
      csvEscape(row.geoDistrict),
      csvEscape(row.geoSector),
      csvEscape(row.geoCell),
      csvEscape(row.geoVillage),
      csvEscape(row.tcUser?.name),
      csvEscape(row.recruitedBy?.name),
      csvEscape(row.compliance),
      ...(omitClients ? [] : [row.clientsRegistered]),
      row.examScore ?? "",
      csvEscape(row.iremboAccountCreatedAt?.toISOString()),
      csvEscape(row.createdAt.toISOString()),
    ].join(",");
  });

  const from = query.createdFrom ?? "all";
  const to = query.createdTo ?? "all";
  return {
    filename: `agent-network-${from}_to_${to}.csv`,
    csv: `${header}\n${lines.join("\n")}\n`,
    truncated,
  };
}

export async function getAgentDetail(id: string, viewer: AuthUser) {
  const agent = await prisma.agent.findUnique({
    where: { id },
    include: {
      tcUser: { select: { name: true } },
      recruitedBy: { select: { name: true } },
      assignments: {
        include: { tcUser: { select: { name: true } } },
        orderBy: { startedAt: "desc" },
      },
      supportLogs: {
        orderBy: { supportedAt: "desc" },
        take: 10,
        include: { tcUser: { select: { name: true } } },
      },
    },
  });

  if (!agent) {
    throw errors.notFound("Agent not found");
  }
  assertCanViewAgent(agent, viewer);

  const portalUser = await prisma.user.findFirst({
    where: { agentId: id },
    select: { id: true, email: true, status: true, name: true },
  });

  const recentVisits = await prisma.visit.findMany({
    where: { agentId: id },
    include: {
      photos: true,
      tcUser: { select: { name: true } },
    },
    orderBy: { startedAt: "desc" },
    take: 10,
  });

  return {
    agent: toPublicAgent(agent, {
      tcName: agent.tcUser?.name,
      recruitedByName: agent.recruitedBy?.name,
      hideLocation: hidesLocationEvidence(viewer.role),
      ...nidExtrasForViewer(agent, viewer),
    }),
    portalAccount: portalUser
      ? {
          id: portalUser.id,
          email: portalUser.email,
          name: portalUser.name,
          status: portalUser.status,
        }
      : null,
    visits: recentVisits
      .map((visit) => ({
      id: visit.id,
      agentId: visit.agentId,
      tcUserId: visit.tcUserId,
      startedAt: visit.startedAt.toISOString(),
      endedAt: visit.endedAt.toISOString(),
      durationMinutes: visit.durationMinutes,
      purpose: visit.purpose,
      activities: visit.activities,
      outcome: visit.outcome,
      location: {
        lat: visit.lat,
        lng: visit.lng,
        accuracyMeters: visit.accuracyMeters ?? undefined,
      },
      distanceFromRegisteredMeters: visit.distanceFromRegisteredMeters,
      validation: visit.validation,
      confirmationStatus: visit.confirmationStatus,
      photoCount: visit.photos.length,
      challenges: visit.challenges ?? undefined,
      supportNeeded: visit.supportNeeded ?? undefined,
      flaggedReason: visit.flaggedReason ?? undefined,
      tcName: visit.tcUser.name,
    }))
      // Partners get visit content only — no GPS, distance or validation.
      .map((visit) =>
        hidesLocationEvidence(viewer.role) ? redactVisitEvidence(visit) : visit,
      ),
    assignments: agent.assignments.map((a) => ({
      id: a.id,
      agentId: a.agentId,
      tcUserId: a.tcUserId,
      tcName: a.tcUser.name,
      startedAt: a.startedAt.toISOString(),
      endedAt: a.endedAt?.toISOString(),
      active: a.active,
    })),
    supportLogs: agent.supportLogs.map((s) => ({
      id: s.id,
      agentId: s.agentId,
      tcUserId: s.tcUserId,
      tcName: s.tcUser.name,
      supportedAt: s.supportedAt.toISOString(),
      channel: s.channel,
      summary: s.summary,
      outcome: s.outcome ?? undefined,
    })),
    tcName: agent.tcUser?.name,
  };
}

/**
 * One-click AGENT portal login for a certified network agent.
 * Sends the set-password invite to the agent's email.
 */
export async function createPortalAccount(
  agentId: string,
  actor: AuthUser,
  meta?: { ip?: string; userAgent?: string },
) {
  if (actor.role !== "ADMIN" && actor.role !== "OPERATIONS_MANAGER") {
    throw errors.forbidden("Only Admin or Ops can create agent portal accounts");
  }

  const agent = await prisma.agent.findUnique({ where: { id: agentId } });
  if (!agent) throw errors.notFound("Agent not found");
  if (agent.status !== "Certified") {
    throw errors.badRequest(
      "Portal accounts can only be created for certified agents",
    );
  }
  const email = agent.email?.trim().toLowerCase();
  if (!email) {
    throw errors.badRequest(
      "Add an email on the agent record before creating a portal account",
    );
  }

  const existing = await prisma.user.findFirst({
    where: { agentId },
    select: { id: true, email: true },
  });
  if (existing) {
    throw errors.conflict(
      `This agent already has a portal account (${existing.email})`,
    );
  }

  const result = await createUser(
    {
      email,
      name: agent.name,
      phone: agent.phone,
      role: "AGENT",
      agentId: agent.id,
      workingProvince: agent.geoProvince,
      workingDistrict: agent.geoDistrict,
    },
    actor,
    meta,
  );

  await writeAuditLog({
    actorUserId: actor.id,
    action: "agent.portal_account",
    objectType: "agent",
    objectId: agent.id,
    summary: `${actor.name} created AGENT portal account for ${agent.code} (${email}).`,
    ip: meta?.ip,
    userAgent: meta?.userAgent,
  });

  return result;
}

export type BulkPortalResult = {
  agentId: string;
  code?: string;
  name?: string;
  outcome: "created" | "skipped" | "failed";
  /** Human-readable reason (why it was skipped / failed). */
  message?: string;
  invite?: "none" | "sent" | "not_configured" | "failed";
};

/**
 * Create portal accounts for several certified agents at once.
 * Runs one at a time (each sends an invite email) and never aborts the batch:
 * every agent gets its own outcome so the UI can show exactly who was skipped
 * (e.g. no email on file) and why.
 */
export async function bulkCreatePortalAccounts(
  agentIds: string[],
  actor: AuthUser,
  meta?: { ip?: string; userAgent?: string },
): Promise<{
  results: BulkPortalResult[];
  created: number;
  skipped: number;
  failed: number;
}> {
  if (actor.role !== "ADMIN" && actor.role !== "OPERATIONS_MANAGER") {
    throw errors.forbidden("Only Admin or Ops can create agent portal accounts");
  }

  const unique = [...new Set(agentIds)];
  const agents = await prisma.agent.findMany({
    where: { id: { in: unique } },
    select: { id: true, code: true, name: true },
  });
  const byId = new Map(agents.map((a) => [a.id, a]));

  const results: BulkPortalResult[] = [];
  for (const agentId of unique) {
    const agent = byId.get(agentId);
    if (!agent) {
      results.push({ agentId, outcome: "failed", message: "Agent not found" });
      continue;
    }
    try {
      const created = await createPortalAccount(agentId, actor, meta);
      results.push({
        agentId,
        code: agent.code,
        name: agent.name,
        outcome: "created",
        invite: created.invite,
      });
    } catch (error) {
      // 400/409 are expected business refusals (no email, not certified, already
      // has an account) -> "skipped"; anything else is a genuine failure.
      const expected =
        error instanceof AppError &&
        (error.statusCode === 400 || error.statusCode === 409);
      if (!expected) {
        logger.error({ err: error, agentId }, "Bulk portal account failed");
      }
      results.push({
        agentId,
        code: agent.code,
        name: agent.name,
        outcome: expected ? "skipped" : "failed",
        message:
          error instanceof Error ? error.message : "Could not create account",
      });
    }
  }

  return {
    results,
    created: results.filter((r) => r.outcome === "created").length,
    skipped: results.filter((r) => r.outcome === "skipped").length,
    failed: results.filter((r) => r.outcome === "failed").length,
  };
}

const PERFORMANCE_ROLES = new Set([
  "ADMIN",
  "OPERATIONS_MANAGER",
  "MD_VIEWER",
  "TERRITORY_COORDINATOR",
  "IREMBO_PARTNER",
]);

/**
 * One agent's performance snapshot: visits, training attendance and
 * evaluations. No GPS / validation evidence is included, so it is safe for
 * Irembo partners as well as staff. A TC only sees their own agents.
 */
export async function getAgentPerformance(id: string, viewer: AuthUser) {
  if (!PERFORMANCE_ROLES.has(viewer.role)) throw errors.forbidden();

  const agent = await prisma.agent.findUnique({
    where: { id },
    select: {
      id: true,
      createdAt: true,
      tcUserId: true,
      recruitedByUserId: true,
      lastVisitAt: true,
      clientsRegistered: true,
      examScore: true,
    },
  });
  if (!agent) throw errors.notFound("Agent not found");
  assertCanViewAgent(agent, viewer);

  const since30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const [visitGroups, visitsLast30, attendance, portalUser, submissions, openCampaigns] =
    await Promise.all([
      prisma.visit.groupBy({
        by: ["confirmationStatus"],
        where: { agentId: id },
        _count: { _all: true },
      }),
      prisma.visit.count({ where: { agentId: id, startedAt: { gte: since30 } } }),
      attendanceSummaryForAgent(agent),
      prisma.user.findFirst({ where: { agentId: id }, select: { id: true } }),
      prisma.evaluationSubmission.findMany({
        where: { agentId: id },
        orderBy: { submittedAt: "desc" },
        take: 50,
        include: { campaign: { select: { id: true, title: true } } },
      }),
      prisma.evaluationCampaign.findMany({
        where: { status: "open" },
        select: { id: true, title: true, closesAt: true },
      }),
    ]);

  const byStatus = Object.fromEntries(
    visitGroups.map((g) => [g.confirmationStatus, g._count._all]),
  ) as Record<string, number>;
  const totalVisits = visitGroups.reduce((sum, g) => sum + g._count._all, 0);
  const confirmed = byStatus.confirmed ?? 0;
  const disputed = byStatus.disputed ?? 0;
  // Only visits the agent actually answered count towards the confirmation rate.
  const answered = confirmed + disputed;

  const submittedCampaignIds = new Set(submissions.map((s) => s.campaignId));
  const pending = openCampaigns.filter((c) => !submittedCampaignIds.has(c.id));
  const avgPercent =
    submissions.length === 0
      ? null
      : Math.round(
          (submissions.reduce((sum, s) => sum + s.percent, 0) /
            submissions.length) *
            10,
        ) / 10;

  return {
    agentId: id,
    clientsRegistered: agent.clientsRegistered,
    examScore: agent.examScore ?? null,
    visits: {
      total: totalVisits,
      last30Days: visitsLast30,
      lastVisitAt: agent.lastVisitAt?.toISOString() ?? null,
      confirmed,
      disputed,
      pending: byStatus.pending ?? 0,
      expired: byStatus.expired ?? 0,
      deliveryFailed: byStatus.delivery_failed ?? 0,
      confirmationRatePercent:
        answered === 0 ? null : Math.round((confirmed / answered) * 1000) / 10,
    },
    training: attendance,
    evaluations: {
      submitted: submissions.length,
      averagePercent: avgPercent,
      // Without a portal login the agent cannot take evaluations at all.
      hasPortalAccount: Boolean(portalUser),
      pending: portalUser
        ? pending.map((c) => ({
            campaignId: c.id,
            title: c.title,
            closesAt: c.closesAt?.toISOString(),
          }))
        : [],
      items: submissions.map((s) => ({
        campaignId: s.campaign.id,
        title: s.campaign.title,
        scoreCorrect: s.scoreCorrect,
        scoreTotal: s.scoreTotal,
        percent: s.percent,
        submittedAt: s.submittedAt.toISOString(),
      })),
    },
  };
}

const PERFORMANCE_REPORT_MAX = 5_000;

export type AgentPerformanceRow = {
  agentId: string;
  code: string;
  name: string;
  status: string;
  province: string;
  district: string;
  tcName: string;
  clientsRegistered: number;
  examScore: number | null;
  visits: {
    total: number;
    confirmed: number;
    disputed: number;
    pending: number;
    confirmationRatePercent: number | null;
  };
  attendanceRatePercent: number | null;
  attendanceAttended: number;
  attendanceMissed: number;
  evaluationAveragePercent: number | null;
  evaluationCount: number;
};

function nullsLastCompare(
  a: number | null,
  b: number | null,
  dir: "asc" | "desc",
): number {
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  return dir === "asc" ? a - b : b - a;
}

async function loadPerformanceReport(
  query: PerformanceReportQuery,
  viewer: AuthUser,
) {
  if (!PERFORMANCE_ROLES.has(viewer.role)) throw errors.forbidden();

  const where =
    buildAgentWhere(
      {
        search: query.search,
        province: query.province,
        district: query.district,
        status: query.status,
        tcUserId: query.tcUserId,
      },
      viewer,
    ) ?? {};

  const agents = await prisma.agent.findMany({
    where,
    select: {
      id: true,
      code: true,
      name: true,
      status: true,
      geoProvince: true,
      geoDistrict: true,
      clientsRegistered: true,
      examScore: true,
      createdAt: true,
      tcUser: { select: { name: true } },
    },
    orderBy: { name: "asc" },
    take: PERFORMANCE_REPORT_MAX + 1,
  });
  const truncated = agents.length > PERFORMANCE_REPORT_MAX;
  const slice = truncated ? agents.slice(0, PERFORMANCE_REPORT_MAX) : agents;
  const rows = await buildPerformanceRows(slice, query.visitFrom, query.visitTo);

  const sorted = [...rows].sort((a, b) => {
    const dir = query.sortDir;
    switch (query.sortBy) {
      case "visits":
        return nullsLastCompare(a.visits.total, b.visits.total, dir);
      case "confirmationRate":
        return nullsLastCompare(
          a.visits.confirmationRatePercent,
          b.visits.confirmationRatePercent,
          dir,
        );
      case "attendanceRate":
        return nullsLastCompare(
          a.attendanceRatePercent,
          b.attendanceRatePercent,
          dir,
        );
      case "evalAverage":
        return nullsLastCompare(
          a.evaluationAveragePercent,
          b.evaluationAveragePercent,
          dir,
        );
      case "clients":
        return nullsLastCompare(a.clientsRegistered, b.clientsRegistered, dir);
      case "name":
      default: {
        const cmp = a.name.localeCompare(b.name);
        return dir === "asc" ? cmp : -cmp;
      }
    }
  });

  const withConfirm = sorted.filter(
    (r) => r.visits.confirmationRatePercent != null,
  );
  const withAttendance = sorted.filter((r) => r.attendanceRatePercent != null);
  const withEval = sorted.filter((r) => r.evaluationAveragePercent != null);

  const avg = (values: number[]) =>
    values.length === 0
      ? null
      : Math.round(
          (values.reduce((sum, v) => sum + v, 0) / values.length) * 10,
        ) / 10;

  return {
    rows: sorted,
    truncated,
    summary: {
      agentCount: sorted.length,
      certifiedCount: sorted.filter((r) => r.status === "Certified").length,
      totalVisits: sorted.reduce((sum, r) => sum + r.visits.total, 0),
      totalClients: sorted.reduce((sum, r) => sum + r.clientsRegistered, 0),
      averageConfirmationRatePercent: avg(
        withConfirm.map((r) => r.visits.confirmationRatePercent!),
      ),
      averageAttendanceRatePercent: avg(
        withAttendance.map((r) => r.attendanceRatePercent!),
      ),
      averageEvaluationPercent: avg(
        withEval.map((r) => r.evaluationAveragePercent!),
      ),
      truncated,
    },
  };
}

/**
 * Network performance table for Irembo / HO (and TCs for their own agents).
 * No GPS or validation evidence. Visit metrics honour an optional date window.
 */
export async function getPerformanceReport(
  query: PerformanceReportQuery,
  viewer: AuthUser,
) {
  const loaded = await loadPerformanceReport(query, viewer);
  const total = loaded.rows.length;
  const start = (query.page - 1) * query.pageSize;
  return {
    summary: loaded.summary,
    data: loaded.rows.slice(start, start + query.pageSize),
    meta: {
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.pageSize),
    },
  };
}

async function buildPerformanceRows(
  agents: Array<{
    id: string;
    code: string;
    name: string;
    status: string;
    geoProvince: string;
    geoDistrict: string;
    clientsRegistered: number;
    examScore: number | null;
    createdAt: Date;
    tcUser: { name: string } | null;
  }>,
  visitFrom?: string,
  visitTo?: string,
): Promise<AgentPerformanceRow[]> {
  if (agents.length === 0) return [];

  const ids = agents.map((a) => a.id);
  const visitWhere: Prisma.VisitWhereInput = {
    agentId: { in: ids },
  };
  if (visitFrom || visitTo) {
    visitWhere.startedAt = {
      ...(visitFrom ? { gte: parseYmdStart(visitFrom) } : {}),
      ...(visitTo ? { lt: parseYmdEndExclusive(visitTo) } : {}),
    };
  }

  const [visitGroups, evalGroups, attendance] = await Promise.all([
    prisma.visit.groupBy({
      by: ["agentId", "confirmationStatus"],
      where: visitWhere,
      _count: { _all: true },
    }),
    prisma.evaluationSubmission.groupBy({
      by: ["agentId"],
      where: { agentId: { in: ids } },
      _avg: { percent: true },
      _count: { _all: true },
    }),
    attendanceRatesForAgents(
      agents.map((a) => ({ id: a.id, createdAt: a.createdAt })),
    ),
  ]);

  const visitsByAgent = new Map<
    string,
    { total: number; confirmed: number; disputed: number; pending: number }
  >();
  for (const id of ids) {
    visitsByAgent.set(id, {
      total: 0,
      confirmed: 0,
      disputed: 0,
      pending: 0,
    });
  }
  for (const g of visitGroups) {
    const bucket = visitsByAgent.get(g.agentId);
    if (!bucket) continue;
    bucket.total += g._count._all;
    if (g.confirmationStatus === "confirmed") bucket.confirmed += g._count._all;
    else if (g.confirmationStatus === "disputed")
      bucket.disputed += g._count._all;
    else if (g.confirmationStatus === "pending") bucket.pending += g._count._all;
  }

  const evalByAgent = new Map(
    evalGroups.map((g) => [
      g.agentId,
      {
        average:
          g._avg.percent == null
            ? null
            : Math.round(g._avg.percent * 10) / 10,
        count: g._count._all,
      },
    ]),
  );

  return agents.map((agent) => {
    const visits = visitsByAgent.get(agent.id)!;
    const answered = visits.confirmed + visits.disputed;
    const attendanceRow = attendance.get(agent.id)!;
    const evalRow = evalByAgent.get(agent.id);
    return {
      agentId: agent.id,
      code: agent.code,
      name: agent.name,
      status: agent.status,
      province: agent.geoProvince,
      district: agent.geoDistrict,
      tcName: agent.tcUser?.name ?? "—",
      clientsRegistered: agent.clientsRegistered,
      examScore: agent.examScore ?? null,
      visits: {
        total: visits.total,
        confirmed: visits.confirmed,
        disputed: visits.disputed,
        pending: visits.pending,
        confirmationRatePercent:
          answered === 0
            ? null
            : Math.round((visits.confirmed / answered) * 1000) / 10,
      },
      attendanceRatePercent: attendanceRow.ratePercent,
      attendanceAttended: attendanceRow.attended,
      attendanceMissed: attendanceRow.missed,
      evaluationAveragePercent: evalRow?.average ?? null,
      evaluationCount: evalRow?.count ?? 0,
    };
  });
}

/** CSV of the performance report (same filters, every loaded row). */
export async function exportPerformanceReportCsv(
  query: PerformanceReportQuery,
  viewer: AuthUser,
): Promise<{ filename: string; csv: string; truncated: boolean }> {
  const loaded = await loadPerformanceReport(query, viewer);
  const omitClients = isIremboPartner(viewer.role);

  const header = [
    "code",
    "name",
    "status",
    "province",
    "district",
    "tcName",
    ...(omitClients ? [] : ["clientsRegistered"]),
    "examScore",
    "visitsTotal",
    "visitsConfirmed",
    "visitsDisputed",
    "visitsPending",
    "confirmationRatePercent",
    "attendanceRatePercent",
    "attendanceAttended",
    "attendanceMissed",
    "evaluationAveragePercent",
    "evaluationCount",
  ].join(",");

  const lines = loaded.rows.map((row) =>
    [
      csvEscape(row.code),
      csvEscape(row.name),
      csvEscape(row.status),
      csvEscape(row.province),
      csvEscape(row.district),
      csvEscape(row.tcName),
      ...(omitClients ? [] : [row.clientsRegistered]),
      row.examScore ?? "",
      row.visits.total,
      row.visits.confirmed,
      row.visits.disputed,
      row.visits.pending,
      row.visits.confirmationRatePercent ?? "",
      row.attendanceRatePercent ?? "",
      row.attendanceAttended,
      row.attendanceMissed,
      row.evaluationAveragePercent ?? "",
      row.evaluationCount,
    ].join(","),
  );

  const from = query.visitFrom ?? "all";
  const to = query.visitTo ?? "all";
  return {
    filename: `agent-performance-${from}_to_${to}.csv`,
    csv: [header, ...lines].join("\n"),
    truncated: loaded.truncated,
  };
}

export type CreateAgentResult = {
  agent: PublicAgent;
  /** Present when Admin create auto-provisioned a linked portal login. */
  portal?: {
    user: { id: string; email: string; name: string };
    invite: "none" | "sent" | "not_configured" | "failed";
  };
};

export async function createAgent(
  input: AgentInput,
  actor: AuthUser,
  meta?: { ip?: string; userAgent?: string },
): Promise<CreateAgentResult> {
  if (!canCreateNetworkMember(actor.role)) {
    throw errors.forbidden();
  }

  const isCoa = actor.role === "COMMUNITY_OPPORTUNITY_ASSOCIATE";
  const isTc = actor.role === "TERRITORY_COORDINATOR";
  const isAdminCreate = actor.role === "ADMIN";

  let tcUserId: string | null = input.tcUserId ?? null;
  if (isTc) tcUserId = actor.id;
  if (isCoa) tcUserId = null;
  if (tcUserId) await assertActiveTc(tcUserId);
  if (actor.role === "ADMIN" && !tcUserId && !isCoa) {
    // Admin may leave unassigned; OK
  }

  // Admin direct hire: always a full certified network agent (same directory row).
  const status = isAdminCreate
    ? "Certified"
    : statusFromApi(input.status ?? "Candidate");
  const email = input.email?.trim().toLowerCase() || null;
  if (isAdminCreate && !email) {
    throw errors.badRequest(
      "Email is required when Admin creates an agent (portal invite uses it)",
    );
  }

  const code = input.code?.trim() || (await nextAgentCode());
  const existingCode = await prisma.agent.findUnique({ where: { code } });
  if (existingCode) {
    throw errors.conflict(`Agent code ${code} already exists`);
  }

  const id = `agent-${Date.now()}`;
  const now = new Date();
  const services = { ...DEFAULT_AGENT_SERVICES, ...(input.services ?? {}) };
  const profile = profileFieldsFromInput(input, { requireNid: true });

  const ops: Prisma.PrismaPromise<unknown>[] = [
    prisma.agent.create({
      data: {
        id,
        code,
        name: input.name.trim(),
        phone: input.phone.trim(),
        email,
        nidVerified: input.nidVerified ?? false,
        status,
        reviewStatus: "accepted",
        nidMasked: profile.nidMasked ?? maskNidFromPhone(input.phone),
        nidCiphertext: profile.nidCiphertext ?? null,
        age: profile.age,
        gender: profile.gender,
        education: profile.education,
        tin: profile.tin,
        businessType: profile.businessType,
        venue: profile.venue,
        emergencyContactName: profile.emergencyContactName,
        emergencyContactPhone: profile.emergencyContactPhone,
        criminalRecordBillId: profile.criminalRecordBillId,
        certificateStorageKey: profile.certificateStorageKey,
        hasPrinterScanner: profile.hasPrinterScanner,
        hasComputer: profile.hasComputer,
        officeType: profile.officeType,
        building: profile.building,
        geoVillage: profile.geoVillage,
        geoProvince: input.geo.province,
        geoDistrict: input.geo.district,
        geoSector: input.geo.sector,
        geoCell: input.geo.cell,
        lat: input.registeredLocation.lat,
        lng: input.registeredLocation.lng,
        accuracyMeters: 5,
        tcUserId,
        recruitedByUserId: actor.id,
        servicesJson: services,
        compliance: "yellow",
        clientsRegistered: input.clientsRegistered ?? 0,
        recruitedThisMonth: input.recruitedThisMonth ?? true,
        reactivatedThisMonth: input.reactivatedThisMonth ?? false,
        // Admin-created certified agents are ready for Irembo work immediately.
        ...(isAdminCreate ? { iremboAccountCreatedAt: now } : {}),
        createdAt: now,
      },
    }),
  ];

  if (tcUserId) {
    ops.push(
      prisma.agentAssignment.create({
        data: {
          agentId: id,
          tcUserId,
          startedAt: now,
          active: true,
        },
      }),
    );
  }

  await prisma.$transaction(ops);

  const agent = await prisma.agent.findUniqueOrThrow({
    where: { id },
    include: {
      tcUser: { select: { name: true } },
      recruitedBy: { select: { name: true } },
    },
  });

  logger.info(
    { agentId: agent.id, code: agent.code, actorUserId: actor.id, status },
    "Network member created",
  );

  const publicAgent = toPublicAgent(agent, {
    tcName: agent.tcUser?.name,
    recruitedByName: agent.recruitedBy?.name,
    ...nidExtrasForViewer(agent, actor),
  });

  if (isAdminCreate) {
    const portal = await createPortalAccount(agent.id, actor, meta);
    return {
      agent: publicAgent,
      portal: {
        user: {
          id: portal.user.id,
          email: portal.user.email,
          name: portal.user.name,
        },
        invite: portal.invite,
      },
    };
  }

  return { agent: publicAgent };
}

export async function updateAgent(
  id: string,
  input: AgentInput,
  actor: AuthUser,
): Promise<PublicAgent> {
  if (!canManageAgents(actor.role) && actor.role !== "TERRITORY_COORDINATOR") {
    throw errors.forbidden();
  }

  const existing = await prisma.agent.findUnique({ where: { id } });
  if (!existing) {
    throw errors.notFound("Agent not found");
  }
  if (
    actor.role === "TERRITORY_COORDINATOR" &&
    existing.tcUserId !== actor.id
  ) {
    throw errors.forbidden();
  }

  const tcUserId =
    actor.role === "TERRITORY_COORDINATOR"
      ? actor.id
      : (input.tcUserId ?? existing.tcUserId);
  if (tcUserId) await assertActiveTc(tcUserId);

  const code = input.code?.trim() || existing.code;
  if (code !== existing.code) {
    const clash = await prisma.agent.findUnique({ where: { code } });
    if (clash) {
      throw errors.conflict(`Agent code ${code} already exists`);
    }
  }

  const previousTc = existing.tcUserId;
  const now = new Date();
  const services = {
    ...DEFAULT_AGENT_SERVICES,
    ...parseJsonServices(existing.servicesJson),
    ...(input.services ?? {}),
  };
  const profile = profileFieldsFromInput(input);

  const agentUpdate = prisma.agent.update({
    where: { id },
    data: {
      code,
      name: input.name.trim(),
      phone: input.phone.trim(),
      email: input.email?.trim() || null,
      nidVerified: input.nidVerified ?? existing.nidVerified,
      status: statusFromApi(input.status ?? statusFromApiSafe(existing.status)),
      ...profile,
      geoProvince: input.geo.province,
      geoDistrict: input.geo.district,
      geoSector: input.geo.sector,
      geoCell: input.geo.cell,
      lat: input.registeredLocation.lat,
      lng: input.registeredLocation.lng,
      tcUserId,
      servicesJson: services,
      clientsRegistered: input.clientsRegistered ?? existing.clientsRegistered,
      recruitedThisMonth:
        input.recruitedThisMonth ?? existing.recruitedThisMonth,
      reactivatedThisMonth:
        input.reactivatedThisMonth ?? existing.reactivatedThisMonth,
    },
    include: {
      tcUser: { select: { name: true } },
      recruitedBy: { select: { name: true } },
    },
  });

  let agent;
  if (tcUserId && previousTc !== tcUserId) {
    const results = await prisma.$transaction([
      prisma.agentAssignment.updateMany({
        where: { agentId: id, active: true },
        data: { active: false, endedAt: now },
      }),
      prisma.agentAssignment.create({
        data: {
          agentId: id,
          tcUserId,
          startedAt: now,
          active: true,
        },
      }),
      agentUpdate,
    ]);
    agent = results[2];
  } else {
    agent = await agentUpdate;
  }

  logger.info({ agentId: id, actorUserId: actor.id }, "Network member updated");

  return toPublicAgent(agent, {
    tcName: agent.tcUser?.name,
    recruitedByName: agent.recruitedBy?.name,
    ...nidExtrasForViewer(agent, actor),
  });
}

function parseJsonServices(json: Prisma.JsonValue) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return {};
  return json as Record<string, unknown>;
}

function statusFromApiSafe(
  status: string,
): "Candidate" | "InTraining" | "ExamPending" | "Certified" | "Inactive" {
  if (
    status === "Candidate" ||
    status === "InTraining" ||
    status === "ExamPending" ||
    status === "Certified" ||
    status === "Inactive"
  ) {
    return status;
  }
  return "Candidate";
}

export async function applyPipelineAction(
  id: string,
  input: PipelineActionInput,
  actor: AuthUser,
): Promise<PublicAgent> {
  if (
    actor.role !== "ADMIN" &&
    actor.role !== "TERRITORY_COORDINATOR" &&
    actor.role !== "OPERATIONS_MANAGER"
  ) {
    throw errors.forbidden();
  }

  const existing = await prisma.agent.findUnique({ where: { id } });
  if (!existing) throw errors.notFound("Agent not found");
  if (
    actor.role === "TERRITORY_COORDINATOR" &&
    existing.tcUserId !== actor.id
  ) {
    throw errors.forbidden();
  }

  const data: Prisma.AgentUpdateInput = {};
  if (input.action === "start_training") {
    data.status = "InTraining";
  } else if (input.action === "record_exam") {
    if (input.examScore === undefined) {
      throw errors.badRequest("examScore is required");
    }
    data.examScore = input.examScore;
    data.status = input.examScore >= 80 ? "ExamPending" : "InTraining";
  } else if (input.action === "certify") {
    const score = input.examScore ?? existing.examScore;
    if (score === null || score === undefined || score < 80) {
      throw errors.badRequest("Exam score must be at least 80% to certify");
    }
    data.status = "Certified";
    data.examScore = score;
    if (input.iremboAccountCreated) {
      data.iremboAccountCreatedAt = new Date();
    }
  }

  const agent = await prisma.agent.update({
    where: { id },
    data,
    include: {
      tcUser: { select: { name: true } },
      recruitedBy: { select: { name: true } },
    },
  });

  await writeAuditLog({
    actorUserId: actor.id,
    action: `agent.pipeline.${input.action}`,
    objectType: "agent",
    objectId: id,
    summary: `Pipeline action ${input.action} on ${agent.code}`,
  });

  return toPublicAgent(agent, {
    tcName: agent.tcUser?.name,
    recruitedByName: agent.recruitedBy?.name,
    ...nidExtrasForViewer(agent, actor),
  });
}

export async function reviewAgent(
  id: string,
  action: "accept" | "reject",
  actor: AuthUser,
): Promise<PublicAgent> {
  const existing = await prisma.agent.findUnique({ where: { id } });
  if (!existing) throw errors.notFound("Agent not found");
  if (
    actor.role !== "ADMIN" &&
    existing.recruitedByUserId !== actor.id
  ) {
    throw errors.forbidden();
  }

  const agent = await prisma.agent.update({
    where: { id },
    data: {
      reviewStatus: action === "accept" ? "accepted" : "rejected",
    },
    include: {
      tcUser: { select: { name: true } },
      recruitedBy: { select: { name: true } },
    },
  });

  return toPublicAgent(agent, {
    tcName: agent.tcUser?.name,
    recruitedByName: agent.recruitedBy?.name,
    ...nidExtrasForViewer(agent, actor),
  });
}

export async function assignTerritoryCoordinator(
  id: string,
  tcUserId: string,
  actor: AuthUser,
): Promise<PublicAgent> {
  if (actor.role !== "ADMIN") throw errors.forbidden();
  await assertActiveTc(tcUserId);

  const existing = await prisma.agent.findUnique({ where: { id } });
  if (!existing) throw errors.notFound("Agent not found");

  const now = new Date();
  await prisma.$transaction([
    prisma.agentAssignment.updateMany({
      where: { agentId: id, active: true },
      data: { active: false, endedAt: now },
    }),
    prisma.agentAssignment.create({
      data: { agentId: id, tcUserId, startedAt: now, active: true },
    }),
    prisma.agent.update({
      where: { id },
      data: { tcUserId, reviewStatus: "accepted" },
    }),
  ]);

  const agent = await prisma.agent.findUniqueOrThrow({
    where: { id },
    include: {
      tcUser: { select: { name: true } },
      recruitedBy: { select: { name: true } },
    },
  });

  return toPublicAgent(agent, {
    tcName: agent.tcUser?.name,
    recruitedByName: agent.recruitedBy?.name,
    ...nidExtrasForViewer(agent, actor),
  });
}

export async function findAgentsForTerritory(opts: {
  type: "province" | "district" | "sector" | "cell";
  name: string;
  districtNames?: string[];
  tcUserId?: string;
}) {
  const where: Prisma.AgentWhereInput = {};
  if (opts.tcUserId) where.tcUserId = opts.tcUserId;

  if (opts.type === "province") {
    where.geoProvince = opts.name;
    if (opts.districtNames && opts.districtNames.length > 0) {
      where.geoDistrict = { in: opts.districtNames };
    }
  } else if (opts.type === "district") {
    where.geoDistrict = opts.name;
  } else if (opts.type === "sector") {
    where.geoSector = opts.name;
  } else {
    where.geoCell = opts.name;
  }

  return prisma.agent.findMany({
    where,
    include: { tcUser: { select: { name: true } } },
    orderBy: { name: "asc" },
  });
}

export async function reassignAgentsInDistrict(
  districtName: string,
  tcUserId: string,
  tx: Prisma.TransactionClient = prisma,
): Promise<number> {
  const agents = await tx.agent.findMany({
    where: { geoDistrict: districtName },
    select: { id: true },
  });
  if (agents.length === 0) return 0;

  const now = new Date();
  const ids = agents.map((a) => a.id);

  await tx.agentAssignment.updateMany({
    where: { agentId: { in: ids }, active: true },
    data: { active: false, endedAt: now },
  });

  await tx.agentAssignment.createMany({
    data: ids.map((agentId) => ({
      agentId,
      tcUserId,
      startedAt: now,
      active: true,
    })),
  });

  await tx.agent.updateMany({
    where: { id: { in: ids } },
    data: { tcUserId },
  });

  return agents.length;
}
