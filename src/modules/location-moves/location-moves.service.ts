import type { LocationChangeStatus, Prisma } from "@prisma/client";
import { writeAuditLog } from "../../lib/audit.js";
import { errors } from "../../lib/errors.js";
import { hidesLocationEvidence } from "../../lib/privacy.js";
import { prisma } from "../../lib/prisma.js";
import { isHoStaff, isIremboPartner, isTc } from "../../lib/roles.js";
import { createNotifications } from "../notifications/notifications.service.js";
import type { AuthUser } from "../../types/express.js";
import type {
  CreateLocationMoveInput,
  DecideLocationMoveInput,
  ListLocationMovesQuery,
} from "./location-moves.schemas.js";

const OPEN_STATUSES: LocationChangeStatus[] = [
  "pending",
  "pending_tc",
  "pending_admin",
];

function isOpenStatus(status: string) {
  return OPEN_STATUSES.includes(status as LocationChangeStatus);
}

async function notifyUsers(
  userIds: string[],
  input: {
    type: string;
    title: string;
    body: string;
    href: string;
    meta?: Prisma.InputJsonValue;
  },
) {
  const unique = [...new Set(userIds.filter(Boolean))];
  if (unique.length === 0) return;
  await createNotifications(
    unique.map((userId) => ({
      userId,
      type: input.type,
      title: input.title,
      body: input.body,
      href: input.href,
      meta: input.meta,
    })),
  );
}

async function listActiveAdminIds() {
  const admins = await prisma.user.findMany({
    where: { role: "ADMIN", status: "active" },
    select: { id: true },
  });
  return admins.map((a) => a.id);
}

function canManageReports(actor: AuthUser) {
  return (
    isHoStaff(actor.role) ||
    isIremboPartner(actor.role) ||
    actor.role === "MD_VIEWER"
  );
}

function parseYmdStart(ymd: string): Date {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, d!, 0, 0, 0));
}

function parseYmdEnd(ymd: string): Date {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, d!, 23, 59, 59, 999));
}

async function findDistrictActiveTc(
  districtName: string,
): Promise<string | null> {
  const territory = await prisma.territory.findFirst({
    where: {
      type: "district",
      name: { equals: districtName, mode: "insensitive" },
    },
    select: { activeTcUserId: true },
  });
  return territory?.activeTcUserId ?? null;
}

type RequestRow = {
  id: string;
  agentId: string;
  requestedByUserId: string;
  status: string;
  reason: string | null;
  fromProvince: string;
  fromDistrict: string;
  fromSector: string;
  fromCell: string;
  fromVillage: string | null;
  fromLat: number;
  fromLng: number;
  fromTcUserId: string | null;
  toProvince: string;
  toDistrict: string;
  toSector: string;
  toCell: string;
  toVillage: string | null;
  toLat: number | null;
  toLng: number | null;
  decidedByUserId: string | null;
  decidedAt: Date | null;
  decisionNote: string | null;
  createdAt: Date;
  updatedAt: Date;
  agent?: { id: string; code: string; name: string; tcUserId: string | null };
  requestedBy?: { id: string; name: string; email: string };
  decidedBy?: { id: string; name: string; email: string } | null;
};

/** Partners see where an agent moves (admin areas) but never GPS coordinates. */
function toPublic(row: RequestRow, viewer?: AuthUser) {
  const hideGps = hidesLocationEvidence(viewer?.role);
  return {
    id: row.id,
    agentId: row.agentId,
    agentCode: row.agent?.code,
    agentName: row.agent?.name,
    requestedByUserId: row.requestedByUserId,
    requestedByName: row.requestedBy?.name,
    status: row.status,
    reason: row.reason ?? undefined,
    from: {
      province: row.fromProvince,
      district: row.fromDistrict,
      sector: row.fromSector,
      cell: row.fromCell,
      village: row.fromVillage ?? undefined,
      lat: hideGps ? undefined : row.fromLat,
      lng: hideGps ? undefined : row.fromLng,
      tcUserId: row.fromTcUserId ?? undefined,
    },
    to: {
      province: row.toProvince,
      district: row.toDistrict,
      sector: row.toSector,
      cell: row.toCell,
      village: row.toVillage ?? undefined,
      lat: hideGps ? undefined : (row.toLat ?? undefined),
      lng: hideGps ? undefined : (row.toLng ?? undefined),
    },
    decidedByUserId: row.decidedByUserId ?? undefined,
    decidedByName: row.decidedBy?.name,
    decidedAt: row.decidedAt?.toISOString(),
    decisionNote: row.decisionNote ?? undefined,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const includePeople = {
  agent: { select: { id: true, code: true, name: true, tcUserId: true } },
  requestedBy: { select: { id: true, name: true, email: true } },
  decidedBy: { select: { id: true, name: true, email: true } },
} as const;

async function assertCanDecide(
  actor: AuthUser,
  row: {
    toDistrict: string;
    fromDistrict: string;
    agent: { tcUserId: string | null };
  },
) {
  if (isHoStaff(actor.role)) return;

  if (isTc(actor.role)) {
    const destTc = await findDistrictActiveTc(row.toDistrict);
    if (destTc && destTc === actor.id) return;
    // Same-district moves: current coordinating TC may approve.
    if (
      row.fromDistrict.toLowerCase() === row.toDistrict.toLowerCase() &&
      row.agent.tcUserId === actor.id
    ) {
      return;
    }
  }

  throw errors.forbidden(
    "Only Admin or the destination district coordinator can decide this move",
  );
}

export async function getMyLocation(actor: AuthUser) {
  if (actor.role !== "AGENT" || !actor.agentId) {
    throw errors.forbidden("Agent portal account required");
  }

  const agent = await prisma.agent.findUnique({
    where: { id: actor.agentId },
    select: {
      id: true,
      code: true,
      name: true,
      geoProvince: true,
      geoDistrict: true,
      geoSector: true,
      geoCell: true,
      geoVillage: true,
      lat: true,
      lng: true,
      tcUserId: true,
    },
  });
  if (!agent) throw errors.notFound("Linked agent profile not found");

  const pending = await prisma.agentLocationChangeRequest.findFirst({
    where: { agentId: agent.id, status: { in: OPEN_STATUSES } },
    include: includePeople,
    orderBy: { createdAt: "desc" },
  });

  return {
    agentId: agent.id,
    code: agent.code,
    name: agent.name,
    current: {
      province: agent.geoProvince,
      district: agent.geoDistrict,
      sector: agent.geoSector,
      cell: agent.geoCell,
      village: agent.geoVillage ?? undefined,
      lat: agent.lat,
      lng: agent.lng,
    },
    pendingRequest: pending ? toPublic(pending) : null,
  };
}

export async function createRequest(
  input: CreateLocationMoveInput,
  actor: AuthUser,
) {
  let agentId = input.agentId;

  if (actor.role === "AGENT") {
    if (!actor.agentId) throw errors.forbidden("Agent portal account required");
    agentId = actor.agentId;
  } else if (isTc(actor.role)) {
    if (!agentId) throw errors.badRequest("agentId is required");
  } else if (isHoStaff(actor.role)) {
    if (!agentId) throw errors.badRequest("agentId is required");
  } else {
    throw errors.forbidden();
  }

  const agent = await prisma.agent.findUnique({ where: { id: agentId! } });
  if (!agent) throw errors.notFound("Agent not found");

  if (isTc(actor.role) && agent.tcUserId !== actor.id) {
    throw errors.forbidden("You can only request moves for your agents");
  }

  const sameLocation =
    agent.geoProvince === input.to.province &&
    agent.geoDistrict === input.to.district &&
    agent.geoSector === input.to.sector &&
    agent.geoCell === input.to.cell &&
    (agent.geoVillage ?? "") === (input.to.village ?? "");
  if (sameLocation) {
    throw errors.badRequest("New location matches the current location");
  }

  const existingPending = await prisma.agentLocationChangeRequest.findFirst({
    where: { agentId: agent.id, status: { in: OPEN_STATUSES } },
  });
  if (existingPending) {
    throw errors.conflict("This agent already has a pending location move");
  }

  const destTcUserId = await findDistrictActiveTc(input.to.district);
  const initialStatus: LocationChangeStatus = destTcUserId
    ? "pending_tc"
    : "pending_admin";

  const row = await prisma.agentLocationChangeRequest.create({
    data: {
      agentId: agent.id,
      requestedByUserId: actor.id,
      status: initialStatus,
      reason: input.reason?.trim() || null,
      fromProvince: agent.geoProvince,
      fromDistrict: agent.geoDistrict,
      fromSector: agent.geoSector,
      fromCell: agent.geoCell,
      fromVillage: agent.geoVillage,
      fromLat: agent.lat,
      fromLng: agent.lng,
      fromTcUserId: agent.tcUserId,
      toProvince: input.to.province,
      toDistrict: input.to.district,
      toSector: input.to.sector,
      toCell: input.to.cell,
      toVillage: input.to.village?.trim() || null,
      toLat: input.to.lat ?? null,
      toLng: input.to.lng ?? null,
    },
    include: includePeople,
  });

  await writeAuditLog({
    actorUserId: actor.id,
    action: "location_move.requested",
    objectType: "AgentLocationChangeRequest",
    objectId: row.id,
    summary: `${agent.code}: ${agent.geoDistrict} → ${input.to.district} (${initialStatus})`,
  });

  const adminIds = await listActiveAdminIds();
  const notifyIds = [
    ...adminIds,
    ...(destTcUserId ? [destTcUserId] : []),
    ...(agent.tcUserId && agent.tcUserId !== destTcUserId
      ? [agent.tcUserId]
      : []),
  ];
  void notifyUsers(notifyIds, {
    type: "location_move.requested",
    title: `Location move: ${agent.code}`,
    body: `${agent.name}: ${agent.geoDistrict} → ${input.to.district}`,
    href: "/location-moves",
    meta: { requestId: row.id, agentId: agent.id },
  }).catch(() => undefined);

  return toPublic(row);
}

export async function listRequests(
  query: ListLocationMovesQuery,
  actor: AuthUser,
) {
  const where: Prisma.AgentLocationChangeRequestWhereInput = {};

  if (actor.role === "AGENT") {
    if (!actor.agentId) throw errors.forbidden();
    where.agentId = actor.agentId;
  } else if (isTc(actor.role)) {
    const myDistricts = await prisma.territory.findMany({
      where: { type: "district", activeTcUserId: actor.id },
      select: { name: true },
    });
    const destNames = myDistricts.map((d) => d.name);
    const statusFilter =
      query.status === "pending"
        ? { status: { in: OPEN_STATUSES } }
        : query.status
          ? { status: query.status }
          : {};
    where.AND = [
      statusFilter,
      {
        OR: [
          { toDistrict: { in: destNames } },
          { agent: { tcUserId: actor.id } },
        ],
      },
    ];
  } else if (canManageReports(actor)) {
    if (query.status === "pending") {
      where.status = { in: OPEN_STATUSES };
    } else if (query.status) {
      where.status = query.status;
    }
  } else {
    throw errors.forbidden();
  }

  if (query.agentId && actor.role !== "AGENT") {
    where.agentId = query.agentId;
  }
  if (query.district) {
    where.AND = [
      ...((where.AND as Prisma.AgentLocationChangeRequestWhereInput[]) ?? []),
      {
        OR: [
          { fromDistrict: { equals: query.district, mode: "insensitive" } },
          { toDistrict: { equals: query.district, mode: "insensitive" } },
        ],
      },
    ];
  }
  if (query.from || query.to) {
    where.createdAt = {
      ...(query.from ? { gte: parseYmdStart(query.from) } : {}),
      ...(query.to ? { lte: parseYmdEnd(query.to) } : {}),
    };
  }

  const rows = await prisma.agentLocationChangeRequest.findMany({
    where,
    include: includePeople,
    orderBy: [{ status: "asc" }, { createdAt: "desc" }],
    take: 500,
  });

  // Deduplicate for TC OR queries
  const seen = new Set<string>();
  const unique = rows.filter((r) => {
    if (seen.has(r.id)) return false;
    seen.add(r.id);
    return true;
  });

  return unique.map((row) => toPublic(row, actor));
}

export async function getRequest(id: string, actor: AuthUser) {
  const row = await prisma.agentLocationChangeRequest.findUnique({
    where: { id },
    include: includePeople,
  });
  if (!row) throw errors.notFound("Location move request not found");

  if (actor.role === "AGENT") {
    if (row.agentId !== actor.agentId) throw errors.forbidden();
  } else if (isTc(actor.role)) {
    try {
      await assertCanDecide(actor, row);
    } catch {
      if (row.agent.tcUserId !== actor.id) throw errors.forbidden();
    }
  } else if (!canManageReports(actor)) {
    throw errors.forbidden();
  }

  return toPublic(row, actor);
}

export async function decideRequest(
  id: string,
  input: DecideLocationMoveInput,
  actor: AuthUser,
) {
  const row = await prisma.agentLocationChangeRequest.findUnique({
    where: { id },
    include: { agent: true },
  });
  if (!row) throw errors.notFound("Location move request not found");
  if (!isOpenStatus(row.status)) {
    throw errors.badRequest("Only open requests can be decided");
  }

  const atTcStage =
    row.status === "pending" || row.status === "pending_tc";
  const atAdminStage = row.status === "pending_admin";

  if (atTcStage && isTc(actor.role) && !isHoStaff(actor.role)) {
    await assertCanDecide(actor, row);
  } else if (atAdminStage || atTcStage) {
    if (!isHoStaff(actor.role)) {
      if (atAdminStage) {
        throw errors.forbidden("Only Admin can decide at the final stage");
      }
      await assertCanDecide(actor, row);
    }
  } else {
    throw errors.badRequest("Request is not awaiting a decision");
  }

  if (input.decision === "rejected") {
    const updated = await prisma.agentLocationChangeRequest.update({
      where: { id },
      data: {
        status: "rejected",
        decidedByUserId: actor.id,
        decidedAt: new Date(),
        decisionNote: input.note?.trim() || null,
      },
      include: includePeople,
    });

    await writeAuditLog({
      actorUserId: actor.id,
      action: "location_move.rejected",
      objectType: "AgentLocationChangeRequest",
      objectId: id,
      summary: `${row.agent.code}: ${row.fromDistrict} → ${row.toDistrict}`,
    });

    const portalAgents = await prisma.user.findMany({
      where: { agentId: row.agentId, status: "active" },
      select: { id: true },
    });
    void notifyUsers(
      [...portalAgents.map((u) => u.id), row.requestedByUserId],
      {
        type: "location_move.rejected",
        title: `Location move rejected: ${row.agent.code}`,
        body: `${row.fromDistrict} → ${row.toDistrict}`,
        href: "/location-moves",
        meta: { requestId: id },
      },
    ).catch(() => undefined);

    return toPublic(updated);
  }

  // TC L1 approve → escalate to Admin (unless Admin is short-circuiting).
  if (atTcStage && isTc(actor.role) && !isHoStaff(actor.role)) {
    const updated = await prisma.agentLocationChangeRequest.update({
      where: { id },
      data: {
        status: "pending_admin",
        decisionNote: input.note?.trim()
          ? `TC approved: ${input.note.trim()}`
          : "TC approved — awaiting Admin",
      },
      include: includePeople,
    });

    await writeAuditLog({
      actorUserId: actor.id,
      action: "location_move.tc_approved",
      objectType: "AgentLocationChangeRequest",
      objectId: id,
      summary: `${row.agent.code}: L1 approved → pending Admin`,
    });

    const adminIds = await listActiveAdminIds();
    void notifyUsers(adminIds, {
      type: "location_move.pending_admin",
      title: `Location move needs Admin: ${row.agent.code}`,
      body: `TC approved ${row.fromDistrict} → ${row.toDistrict}`,
      href: "/location-moves",
      meta: { requestId: id },
    }).catch(() => undefined);

    return toPublic(updated);
  }

  // Admin L2 (or Admin short-circuit from L1).
  if (!isHoStaff(actor.role)) {
    throw errors.forbidden("Only Admin can finalize this move");
  }

  const destTcUserId = await findDistrictActiveTc(row.toDistrict);
  const nextTcUserId = destTcUserId ?? row.agent.tcUserId;
  const now = new Date();
  const previousTc = row.agent.tcUserId;

  const ops: Prisma.PrismaPromise<unknown>[] = [
    prisma.agent.update({
      where: { id: row.agentId },
      data: {
        geoProvince: row.toProvince,
        geoDistrict: row.toDistrict,
        geoSector: row.toSector,
        geoCell: row.toCell,
        geoVillage: row.toVillage,
        ...(row.toLat != null ? { lat: row.toLat } : {}),
        ...(row.toLng != null ? { lng: row.toLng } : {}),
        ...(nextTcUserId ? { tcUserId: nextTcUserId } : {}),
      },
    }),
    prisma.agentLocationChangeRequest.update({
      where: { id },
      data: {
        status: "approved",
        decidedByUserId: actor.id,
        decidedAt: now,
        decisionNote: input.note?.trim() || null,
      },
    }),
  ];

  if (nextTcUserId && previousTc !== nextTcUserId) {
    ops.unshift(
      prisma.agentAssignment.updateMany({
        where: { agentId: row.agentId, active: true },
        data: { active: false, endedAt: now },
      }),
      prisma.agentAssignment.create({
        data: {
          agentId: row.agentId,
          tcUserId: nextTcUserId,
          startedAt: now,
          active: true,
        },
      }),
    );
  }

  await prisma.$transaction(ops);

  const updated = await prisma.agentLocationChangeRequest.findUniqueOrThrow({
    where: { id },
    include: includePeople,
  });

  await writeAuditLog({
    actorUserId: actor.id,
    action: "location_move.approved",
    objectType: "AgentLocationChangeRequest",
    objectId: id,
    summary: `${row.agent.code}: ${row.fromDistrict} → ${row.toDistrict}${
      nextTcUserId && previousTc !== nextTcUserId
        ? ` (TC reassigned)`
        : ""
    }${atTcStage ? " (Admin short-circuit)" : ""}`,
  });

  const portalAgents = await prisma.user.findMany({
    where: { agentId: row.agentId, status: "active" },
    select: { id: true },
  });
  void notifyUsers(
    [...portalAgents.map((u) => u.id), row.requestedByUserId],
    {
      type: "location_move.approved",
      title: `Location move approved: ${row.agent.code}`,
      body: `${row.fromDistrict} → ${row.toDistrict}`,
      href: actor.role === "AGENT" ? "/agent" : "/location-moves",
      meta: { requestId: id },
    },
  ).catch(() => undefined);

  return toPublic(updated);
}

export async function cancelRequest(id: string, actor: AuthUser) {
  const row = await prisma.agentLocationChangeRequest.findUnique({
    where: { id },
    include: { agent: true },
  });
  if (!row) throw errors.notFound("Location move request not found");
  if (!isOpenStatus(row.status)) {
    throw errors.badRequest("Only open requests can be cancelled");
  }

  const isRequester = row.requestedByUserId === actor.id;
  const isSelfAgent =
    actor.role === "AGENT" && actor.agentId === row.agentId;
  if (!isRequester && !isSelfAgent && !isHoStaff(actor.role)) {
    throw errors.forbidden();
  }

  const updated = await prisma.agentLocationChangeRequest.update({
    where: { id },
    data: {
      status: "cancelled",
      decidedByUserId: actor.id,
      decidedAt: new Date(),
      decisionNote: "Cancelled by requester",
    },
    include: includePeople,
  });

  await writeAuditLog({
    actorUserId: actor.id,
    action: "location_move.cancelled",
    objectType: "AgentLocationChangeRequest",
    objectId: id,
    summary: `${row.agent.code}: cancelled`,
  });

  return toPublic(updated);
}

export async function movementReport(
  query: ListLocationMovesQuery,
  actor: AuthUser,
) {
  if (!canManageReports(actor)) throw errors.forbidden();

  const where: Prisma.AgentLocationChangeRequestWhereInput = {};
  if (query.status) where.status = query.status;
  if (query.district) {
    where.OR = [
      { fromDistrict: { equals: query.district, mode: "insensitive" } },
      { toDistrict: { equals: query.district, mode: "insensitive" } },
    ];
  }
  if (query.from || query.to) {
    where.decidedAt = {
      ...(query.from ? { gte: parseYmdStart(query.from) } : {}),
      ...(query.to ? { lte: parseYmdEnd(query.to) } : {}),
    };
  }

  const rows = await prisma.agentLocationChangeRequest.findMany({
    where,
    include: includePeople,
    orderBy: { decidedAt: "desc" },
    take: 2000,
  });

  return {
    total: rows.length,
    movements: rows.map((row) => toPublic(row, actor)),
  };
}

function csvEscape(value: string | number | null | undefined): string {
  const s = value == null ? "" : String(value);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export async function exportReportCsv(
  query: ListLocationMovesQuery,
  actor: AuthUser,
) {
  const report = await movementReport(query, actor);
  const header = [
    "id",
    "agent_code",
    "agent_name",
    "status",
    "from_province",
    "from_district",
    "from_sector",
    "to_province",
    "to_district",
    "to_sector",
    "requested_by",
    "decided_by",
    "decided_at",
    "reason",
    "decision_note",
    "created_at",
  ].join(",");

  const lines = report.movements.map((m) =>
    [
      m.id,
      m.agentCode,
      m.agentName,
      m.status,
      m.from.province,
      m.from.district,
      m.from.sector,
      m.to.province,
      m.to.district,
      m.to.sector,
      m.requestedByName,
      m.decidedByName,
      m.decidedAt,
      m.reason,
      m.decisionNote,
      m.createdAt,
    ]
      .map(csvEscape)
      .join(","),
  );

  return {
    filename: `location-moves-${new Date().toISOString().slice(0, 10)}.csv`,
    csv: [header, ...lines].join("\n"),
  };
}
