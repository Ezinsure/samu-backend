import type {
  Prisma,
  StockTransferItemDecision,
  StockTransferStatus,
  UserRole,
} from "@prisma/client";
import { env } from "../../config/env.js";
import { writeAuditLog } from "../../lib/audit.js";
import { stockAssignmentEmail } from "../../lib/email-templates.js";
import { errors } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { sendMail } from "../../lib/mailer.js";
import { prisma } from "../../lib/prisma.js";
import type { AuthUser } from "../../types/express.js";
import { formatAttributeLabel } from "./stock-attributes.js";
import {
  creditBalance,
  debitBalance,
  isQuantityTracked,
  releaseHolderReservation,
  releaseWarehouseReservation,
  reserveHolder,
  reserveWarehouse,
} from "./stock-balance.service.js";
import type {
  CreateAssignmentInput,
  DeclineTransferInput,
  HolderUnitsQuery,
  ListTransfersQuery,
  PreviewAssignmentInput,
  RespondQuantityAssignmentInput,
  RespondTransferInput,
} from "./stock.schemas.js";

function normalizeSerial(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/g, "");
}

type RequestMeta = { ip?: string; userAgent?: string };

const HOLDER_ROLES: UserRole[] = [
  "TERRITORY_COORDINATOR",
  "COMMUNITY_OPPORTUNITY_ASSOCIATE",
];

export function isAdmin(actor: AuthUser) {
  return actor.role === "ADMIN" || actor.role === "OPERATIONS_MANAGER";
}

export function isHolderRole(role: UserRole) {
  return HOLDER_ROLES.includes(role);
}

function requireAdmin(actor: AuthUser) {
  if (!isAdmin(actor)) {
    throw errors.forbidden("Only Admin or Operations Manager can assign stock");
  }
}

function canCreateAssignment(actor: AuthUser) {
  return isAdmin(actor) || isHolderRole(actor.role);
}

function rejectedSerialRestore(fromUserId: string | null) {
  if (fromUserId) {
    return { status: "with_holder" as const, holderUserId: fromUserId };
  }
  return { status: "in_warehouse" as const, holderUserId: null };
}

export function requireStockAccess(actor: AuthUser) {
  if (!isAdmin(actor) && !isHolderRole(actor.role)) {
    throw errors.forbidden(
      "Stock access is limited to Admin, Operations Manager, TC, and COA",
    );
  }
}

export const transferInclude = {
  toUser: { select: { id: true, name: true, email: true, role: true } },
  fromUser: { select: { id: true, name: true, email: true, role: true } },
  createdBy: { select: { id: true, name: true, email: true } },
  type: { select: { id: true, key: true, label: true, trackingMode: true } },
  items: {
    orderBy: { createdAt: "asc" as const },
    include: {
      unit: {
        select: {
          id: true,
          serial: true,
          status: true,
          condition: true,
          type: { select: { id: true, key: true, label: true } },
        },
      },
    },
  },
  events: {
    orderBy: { createdAt: "desc" as const },
    take: 50,
    include: {
      actor: { select: { id: true, name: true, email: true } },
    },
  },
} satisfies Prisma.StockTransferInclude;

export function toPublicTransfer(
  row: Prisma.StockTransferGetPayload<{ include: typeof transferInclude }>,
) {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    revision: row.revision,
    confirmedRevision: row.confirmedRevision ?? undefined,
    holderConfirmedRevision: row.holderConfirmedRevision ?? undefined,
    officeConfirmedRevision: row.officeConfirmedRevision ?? undefined,
    reasonCode: row.reasonCode ?? undefined,
    note: row.note ?? undefined,
    fromUser: row.fromUser,
    toUser: row.toUser,
    createdBy: row.createdBy,
    type: row.type
      ? {
          id: row.type.id,
          key: row.type.key,
          label: row.type.label,
          trackingMode: row.type.trackingMode,
        }
      : undefined,
    quantity: row.quantity ?? undefined,
    isQuantity: Boolean(row.quantity && row.typeId && row.items.length === 0),
    respondedAt: row.respondedAt?.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    items: row.items.map((item) => ({
      id: item.id,
      unitId: item.unitId,
      serial: item.serialSnapshot,
      typeKey: item.typeKeySnapshot,
      typeLabel: item.typeLabelSnapshot,
      condition: item.condition ?? undefined,
      decision: item.decision,
      decisionNote: item.decisionNote ?? undefined,
      unit: {
        id: item.unit.id,
        serial: item.unit.serial,
        status: item.unit.status,
        condition: item.unit.condition ?? undefined,
        type: item.unit.type,
      },
    })),
    events: row.events.map((event) => ({
      id: event.id,
      type: event.type,
      note: event.note ?? undefined,
      revision: event.revision ?? undefined,
      payload:
        event.payload &&
        typeof event.payload === "object" &&
        !Array.isArray(event.payload)
          ? (event.payload as Record<string, unknown>)
          : undefined,
      actor: event.actor,
      createdAt: event.createdAt.toISOString(),
    })),
    itemCount: row.quantity && row.items.length === 0 ? row.quantity : row.items.length,
    holderConfirmed: row.holderConfirmedRevision === row.revision,
    officeConfirmed: row.officeConfirmedRevision === row.revision,
  };
}

export async function loadTransferOrThrow(id: string) {
  const row = await prisma.stockTransfer.findUnique({
    where: { id },
    include: transferInclude,
  });
  if (!row) throw errors.notFound("Transfer not found");
  return row;
}

export function assertCanViewTransfer(
  transfer: { toUserId: string; createdByUserId: string; fromUserId: string | null },
  actor: AuthUser,
) {
  if (isAdmin(actor)) return;
  if (transfer.toUserId === actor.id) return;
  if (transfer.createdByUserId === actor.id) return;
  if (transfer.fromUserId === actor.id) return;
  throw errors.forbidden("You cannot view this transfer");
}

export function summarizeTypes(
  items: Array<{ typeLabelSnapshot: string }>,
): string {
  const counts = new Map<string, number>();
  for (const item of items) {
    counts.set(
      item.typeLabelSnapshot,
      (counts.get(item.typeLabelSnapshot) ?? 0) + 1,
    );
  }
  return [...counts.entries()]
    .map(([label, count]) => `${count}× ${label}`)
    .join(", ");
}

export async function listAssignableHolders(actor: AuthUser) {
  requireStockAccess(actor);
  const rows = await prisma.user.findMany({
    where: {
      role: { in: HOLDER_ROLES },
      status: "active",
      ...(isHolderRole(actor.role) ? { id: { not: actor.id } } : {}),
    },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      workingDistrict: true,
      workingProvince: true,
    },
    orderBy: [{ name: "asc" }],
  });
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    workingDistrict: row.workingDistrict ?? undefined,
    workingProvince: row.workingProvince ?? undefined,
  }));
}

async function createQuantityAssignment(input: {
  type: { id: string; key: string; label: string; trackingMode: string };
  quantity: number;
  holder: { id: string; name: string; email: string };
  actor: AuthUser;
  fromUserId?: string | null;
  note?: string;
  reasonCode?: string;
  meta?: RequestMeta;
}) {
  const { type, quantity, holder, actor } = input;
  const fromUserId = input.fromUserId ?? null;
  const reasonCode =
    input.reasonCode?.trim() ||
    (fromUserId ? "peer_assign" : "warehouse_assign");

  const transferId = await prisma.$transaction(async (tx) => {
    if (fromUserId) {
      await reserveHolder(tx, type.id, fromUserId, quantity);
    } else {
      await reserveWarehouse(tx, type.id, quantity);
    }
    const created = await tx.stockTransfer.create({
      data: {
        kind: "assignment",
        status: "pending",
        fromUserId,
        toUserId: holder.id,
        typeId: type.id,
        quantity,
        createdByUserId: actor.id,
        note: input.note?.trim() || null,
        reasonCode,
        events: {
          create: {
            type: "submitted",
            actorUserId: actor.id,
            revision: 1,
            note: input.note?.trim() || null,
            payload: {
              itemCount: quantity,
              toUserId: holder.id,
              fromUserId,
              quantity,
              typeKey: type.key,
            },
          },
        },
      },
    });
    await tx.stockBalanceMovement.create({
      data: {
        typeId: type.id,
        quantity,
        kind: "assign",
        fromHolderId: fromUserId,
        toHolderId: holder.id,
        actorUserId: actor.id,
        reasonCode,
        note: input.note?.trim() || null,
        refType: "stock_transfer",
        refId: created.id,
      },
    });
    return created.id;
  });

  const full = await loadTransferOrThrow(transferId);
  await writeAuditLog({
    actorUserId: actor.id,
    action: "stock.transfer_assign",
    objectType: "stock_transfer",
    objectId: full.id,
    summary: `${actor.name} assigned ${quantity}× ${type.label} to ${holder.name}.`,
    ip: input.meta?.ip,
    userAgent: input.meta?.userAgent,
  });

  try {
    await sendMail(
      stockAssignmentEmail({
        to: holder.email,
        name: holder.name,
        assignedByName: actor.name,
        itemCount: quantity,
        typeSummary: `${quantity}× ${type.label}`,
        note: input.note,
        confirmUrl: `${env.FRONTEND_ORIGIN}/my-stock/incoming/${full.id}`,
      }),
    );
  } catch (error) {
    logger.warn(
      { err: error, transferId: full.id, to: holder.email },
      "Failed to send stock assignment email",
    );
  }

  return toPublicTransfer(full);
}

export type AssignmentPreviewRowStatus =
  | "ready"
  | "not_found"
  | "wrong_type"
  | "not_in_warehouse"
  | "held_by_other"
  | "pending_assignment"
  | "duplicate_in_paste";

/**
 * Validate pasted serials for assignment — warehouse, type, and not already
 * on a pending handoff. Mirrors createAssignment guards without writing.
 */
export async function previewAssignment(
  input: PreviewAssignmentInput,
  actor: AuthUser,
) {
  if (!canCreateAssignment(actor)) {
    throw errors.forbidden("Not allowed to assign stock");
  }
  const peerMode = isHolderRole(actor.role);

  const type = await prisma.stockItemType.findUnique({
    where: { key: input.typeKey },
  });
  if (!type || !type.enabled) {
    throw errors.badRequest(`Device type is unavailable: ${input.typeKey}`);
  }
  if (isQuantityTracked(type)) {
    throw errors.badRequest(
      "Quantity-tracked types are assigned by count, not by pasted serials",
    );
  }

  const ordered: string[] = [];
  for (const raw of input.serials) {
    const serial = normalizeSerial(raw);
    if (!serial) continue;
    ordered.push(serial);
  }

  const uniqueSerials = [...new Set(ordered)];
  const units = await prisma.stockUnit.findMany({
    where: { serial: { in: uniqueSerials, mode: "insensitive" } },
    include: {
      type: { select: { id: true, key: true, label: true } },
      holder: { select: { id: true, name: true } },
    },
  });
  const bySerial = new Map(
    units.map((u) => [normalizeSerial(u.serial), u] as const),
  );

  const unitIds = units.map((u) => u.id);
  const busy =
    unitIds.length > 0
      ? await prisma.stockTransferItem.findMany({
          where: {
            unitId: { in: unitIds },
            transfer: { status: "pending", kind: "assignment" },
          },
          select: { unitId: true },
        })
      : [];
  const busyIds = new Set(busy.map((b) => b.unitId));

  const rows: Array<{
    serial: string;
    status: AssignmentPreviewRowStatus;
    unitId?: string;
    detail?: string;
  }> = [];

  const readyIds: string[] = [];
  const firstSeen = new Set<string>();

  for (const serial of ordered) {
    if (firstSeen.has(serial)) {
      rows.push({
        serial,
        status: "duplicate_in_paste",
        detail: "Repeated in this paste",
      });
      continue;
    }
    firstSeen.add(serial);

    const unit = bySerial.get(serial);
    if (!unit) {
      rows.push({ serial, status: "not_found", detail: "Not in the system" });
      continue;
    }
    if (unit.type.key !== type.key) {
      rows.push({
        serial,
        status: "wrong_type",
        unitId: unit.id,
        detail: `Registered as ${unit.type.label}`,
      });
      continue;
    }
    if (busyIds.has(unit.id)) {
      rows.push({
        serial,
        status: "pending_assignment",
        unitId: unit.id,
        detail: "Already on a pending assignment",
      });
      continue;
    }
    if (peerMode) {
      if (unit.holderUserId !== actor.id || unit.status !== "with_holder") {
        rows.push({
          serial,
          status:
            unit.holderUserId && unit.holderUserId !== actor.id
              ? "held_by_other"
              : "not_in_warehouse",
          unitId: unit.id,
          detail:
            unit.holderUserId && unit.holderUserId !== actor.id
              ? `Held by ${unit.holder?.name ?? "another holder"}`
              : `Not in your on-hand stock (${unit.status})`,
        });
        continue;
      }
    } else {
      if (unit.holderUserId) {
        rows.push({
          serial,
          status: "held_by_other",
          unitId: unit.id,
          detail: unit.holder
            ? `Held by ${unit.holder.name}`
            : "Already assigned to a holder",
        });
        continue;
      }
      if (unit.status !== "in_warehouse") {
        rows.push({
          serial,
          status: "not_in_warehouse",
          unitId: unit.id,
          detail: `Status: ${unit.status}`,
        });
        continue;
      }
    }

    rows.push({ serial, status: "ready", unitId: unit.id });
    readyIds.push(unit.id);
  }

  const ready = rows.filter((r) => r.status === "ready").length;
  return {
    type: { id: type.id, key: type.key, label: type.label },
    total: rows.length,
    ready,
    blocked: rows.length - ready,
    rows,
    readyUnitIds: readyIds,
  };
}

export async function createAssignment(
  input: CreateAssignmentInput,
  actor: AuthUser,
  meta?: RequestMeta,
) {
  if (!canCreateAssignment(actor)) {
    throw errors.forbidden("Not allowed to assign stock");
  }
  const peerMode = isHolderRole(actor.role);
  const fromUserId = peerMode ? actor.id : null;

  const holder = await prisma.user.findUnique({
    where: { id: input.toUserId },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      status: true,
    },
  });
  if (!holder || holder.status !== "active" || !isHolderRole(holder.role)) {
    throw errors.badRequest(
      "Assignee must be an active Territory Coordinator or COA",
    );
  }
  if (holder.id === actor.id) {
    throw errors.badRequest("You cannot assign stock to yourself");
  }

  const reasonCode =
    input.reasonCode?.trim() ||
    (peerMode ? "peer_assign" : "warehouse_assign");

  // Quantity-tracked type assignment (e.g. SIMs): no per-serial items.
  if (input.typeKey && input.quantity && !input.unitIds?.length) {
    const type = await prisma.stockItemType.findUnique({
      where: { key: input.typeKey },
    });
    if (!type || !type.enabled) {
      throw errors.badRequest(`Device type is unavailable: ${input.typeKey}`);
    }
    if (isQuantityTracked(type)) {
      return createQuantityAssignment({
        type,
        quantity: input.quantity,
        holder,
        actor,
        fromUserId,
        note: input.note,
        reasonCode,
        meta,
      });
    }
  }

  let units = await prisma.stockUnit.findMany({
    where: input.unitIds?.length
      ? { id: { in: input.unitIds } }
      : peerMode
        ? {
            status: "with_holder",
            holderUserId: actor.id,
            type: { key: input.typeKey! },
          }
        : {
            status: "in_warehouse",
            holderUserId: null,
            type: { key: input.typeKey! },
          },
    include: { type: true },
    orderBy: [{ createdAt: "asc" }],
    take: input.unitIds?.length ? undefined : input.quantity,
  });

  if (input.unitIds?.length) {
    const found = new Set(units.map((u) => u.id));
    const missing = input.unitIds.filter((id) => !found.has(id));
    if (missing.length > 0) {
      throw errors.badRequest("One or more selected units were not found");
    }
    const notReady = peerMode
      ? units.filter(
          (u) => u.status !== "with_holder" || u.holderUserId !== actor.id,
        )
      : units.filter(
          (u) => u.status !== "in_warehouse" || u.holderUserId !== null,
        );
    if (notReady.length > 0) {
      throw errors.badRequest(
        peerMode
          ? `These serials are not in your on-hand stock: ${notReady
              .map((u) => u.serial)
              .join(", ")}`
          : `These serials are not in warehouse: ${notReady
              .map((u) => u.serial)
              .join(", ")}`,
      );
    }
  } else if (units.length < (input.quantity ?? 0)) {
    throw errors.badRequest(
      peerMode
        ? `Only ${units.length} on-hand unit(s) available for this type`
        : `Only ${units.length} warehouse unit(s) available for this type`,
    );
  }

  // Guard against units already on another pending assignment.
  const busy = await prisma.stockTransferItem.findMany({
    where: {
      unitId: { in: units.map((u) => u.id) },
      transfer: { status: "pending", kind: "assignment" },
    },
    select: { unit: { select: { serial: true } } },
  });
  if (busy.length > 0) {
    throw errors.conflict(
      `Already on a pending assignment: ${busy
        .map((b) => b.unit.serial)
        .join(", ")}`,
    );
  }

  const transfer = await prisma.$transaction(async (tx) => {
    const created = await tx.stockTransfer.create({
      data: {
        kind: "assignment",
        status: "pending",
        fromUserId,
        toUserId: holder.id,
        createdByUserId: actor.id,
        note: input.note?.trim() || null,
        reasonCode,
        items: {
          create: units.map((unit) => ({
            unitId: unit.id,
            serialSnapshot: unit.serial,
            typeKeySnapshot: unit.type.key,
            typeLabelSnapshot: unit.type.label,
            condition: unit.condition,
          })),
        },
        events: {
          create: {
            type: "created",
            actorUserId: actor.id,
            revision: 1,
            note: input.note?.trim() || null,
            payload: {
              itemCount: units.length,
              toUserId: holder.id,
              fromUserId,
            },
          },
        },
      },
    });

    for (const unit of units) {
      const updated = await tx.stockUnit.updateMany({
        where: peerMode
          ? {
              id: unit.id,
              status: "with_holder",
              holderUserId: actor.id,
            }
          : {
              id: unit.id,
              status: "in_warehouse",
              holderUserId: null,
            },
        data: {
          status: "in_transit",
          holderUserId: holder.id,
        },
      });
      if (updated.count !== 1) {
        throw errors.conflict(
          `Unit ${unit.serial} changed during assignment; retry`,
        );
      }
      await tx.stockMovement.create({
        data: {
          unitId: unit.id,
          type: "assign",
          fromHolderId: fromUserId,
          toHolderId: holder.id,
          actorUserId: actor.id,
          reasonCode,
          note: input.note?.trim() || null,
          refType: "stock_transfer",
          refId: created.id,
        },
      });
    }

    return created.id;
  });

  const full = await loadTransferOrThrow(transfer);

  await writeAuditLog({
    actorUserId: actor.id,
    action: "stock.transfer_assign",
    objectType: "stock_transfer",
    objectId: full.id,
    summary: `${actor.name} assigned ${full.items.length} unit(s) to ${holder.name}.`,
    ip: meta?.ip,
    userAgent: meta?.userAgent,
  });

  try {
    await sendMail(
      stockAssignmentEmail({
        to: holder.email,
        name: holder.name,
        assignedByName: actor.name,
        itemCount: full.items.length,
        typeSummary: summarizeTypes(full.items),
        note: input.note,
        confirmUrl: `${env.FRONTEND_ORIGIN}/my-stock/incoming/${full.id}`,
      }),
    );
  } catch (error) {
    logger.warn(
      { err: error, transferId: full.id, to: holder.email },
      "Failed to send stock assignment email",
    );
  }

  return toPublicTransfer(full);
}

export async function listTransfers(
  query: ListTransfersQuery,
  actor: AuthUser,
) {
  requireStockAccess(actor);

  const where: Prisma.StockTransferWhereInput = {};
  if (query.kind) where.kind = query.kind;
  if (query.status) where.status = query.status;

  if (isAdmin(actor)) {
    if (query.toUserId) where.toUserId = query.toUserId;
    if (query.fromUserId) where.fromUserId = query.fromUserId;
    if (query.userId) {
      where.OR = [{ toUserId: query.userId }, { fromUserId: query.userId }];
    }
    if (query.mine && query.direction === "incoming") {
      where.toUserId = actor.id;
    } else if (query.mine && query.direction === "outgoing") {
      where.fromUserId = actor.id;
    } else if (query.mine) {
      where.OR = [{ toUserId: actor.id }, { fromUserId: actor.id }];
    } else if (query.direction === "incoming") {
      where.toUserId = query.toUserId ?? undefined;
    } else if (query.direction === "outgoing") {
      where.fromUserId = { not: null };
    }
  } else if (query.direction === "incoming") {
    where.toUserId = actor.id;
  } else if (query.direction === "outgoing") {
    where.fromUserId = actor.id;
  } else {
    where.OR = [{ toUserId: actor.id }, { fromUserId: actor.id }];
  }

  if (query.createdFrom || query.createdTo) {
    where.createdAt = {
      ...(query.createdFrom
        ? { gte: new Date(`${query.createdFrom}T00:00:00.000Z`) }
        : {}),
      ...(query.createdTo
        ? { lte: new Date(`${query.createdTo}T23:59:59.999Z`) }
        : {}),
    };
  }

  const search = query.search?.trim();
  if (search) {
    const searchOr: Prisma.StockTransferWhereInput[] = [
      { note: { contains: search, mode: "insensitive" } },
      { toUser: { name: { contains: search, mode: "insensitive" } } },
      { toUser: { email: { contains: search, mode: "insensitive" } } },
      { fromUser: { name: { contains: search, mode: "insensitive" } } },
      { fromUser: { email: { contains: search, mode: "insensitive" } } },
      {
        items: {
          some: {
            unit: { serial: { contains: search, mode: "insensitive" } },
          },
        },
      },
      { type: { label: { contains: search, mode: "insensitive" } } },
      { type: { key: { contains: search, mode: "insensitive" } } },
    ];
    where.AND = [
      ...(Array.isArray(where.AND)
        ? where.AND
        : where.AND
          ? [where.AND]
          : []),
      { OR: searchOr },
    ];
  }

  const skip = (query.page - 1) * query.pageSize;
  const [total, rows] = await Promise.all([
    prisma.stockTransfer.count({ where }),
    prisma.stockTransfer.findMany({
      where,
      include: transferInclude,
      orderBy: [{ createdAt: query.sort === "oldest" ? "asc" : "desc" }],
      skip,
      take: query.pageSize,
    }),
  ]);

  return {
    data: rows.map(toPublicTransfer),
    page: query.page,
    pageSize: query.pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
  };
}

export async function getTransfer(id: string, actor: AuthUser) {
  requireStockAccess(actor);
  const row = await loadTransferOrThrow(id);
  assertCanViewTransfer(row, actor);
  return toPublicTransfer(row);
}

export async function acceptAllTransfer(
  id: string,
  actor: AuthUser,
  meta?: RequestMeta,
) {
  const row = await loadTransferOrThrow(id);
  assertCanViewTransfer(row, actor);
  if (row.toUserId !== actor.id && !isAdmin(actor)) {
    throw errors.forbidden("Only the assigned holder can accept this transfer");
  }
  if (row.status !== "pending") {
    throw errors.badRequest("Transfer is no longer pending");
  }

  if (row.quantity && row.typeId && row.items.length === 0) {
    return respondQuantityAssignment(id, { accept: true }, actor, meta);
  }

  return respondToTransfer(
    id,
    {
      decisions: row.items.map((item) => ({
        itemId: item.id,
        decision: "accepted" as const,
      })),
    },
    actor,
    meta,
  );
}

export async function declineTransfer(
  id: string,
  input: DeclineTransferInput,
  actor: AuthUser,
  meta?: RequestMeta,
) {
  const row = await loadTransferOrThrow(id);
  assertCanViewTransfer(row, actor);
  if (row.toUserId !== actor.id && !isAdmin(actor)) {
    throw errors.forbidden("Only the assigned holder can decline this transfer");
  }
  if (row.status !== "pending") {
    throw errors.badRequest("Transfer is no longer pending");
  }

  if (row.quantity && row.typeId && row.items.length === 0) {
    return respondQuantityAssignment(
      id,
      { accept: false, note: input.note },
      actor,
      meta,
    );
  }

  return respondToTransfer(
    id,
    {
      decisions: row.items.map((item) => ({
        itemId: item.id,
        decision: "declined" as const,
        note: input.note,
      })),
      note: input.note,
    },
    actor,
    meta,
  );
}

/** Cancel a pending assignment: sender, or Admin/Ops. */
export async function cancelAssignment(
  id: string,
  actor: AuthUser,
  meta?: RequestMeta,
  note?: string,
) {
  requireStockAccess(actor);
  const row = await loadTransferOrThrow(id);
  if (row.kind !== "assignment") {
    throw errors.badRequest("Only pending assignments can be cancelled here");
  }
  if (row.status !== "pending") {
    throw errors.badRequest("Only pending assignments can be cancelled");
  }
  const isSender = Boolean(row.fromUserId && row.fromUserId === actor.id);
  if (!isAdmin(actor) && !isSender) {
    throw errors.forbidden(
      "Only the sender or Admin can cancel a pending assignment",
    );
  }
  if (!row.fromUserId && !isAdmin(actor)) {
    throw errors.forbidden("Only Admin can cancel warehouse assignments");
  }

  const cancelNote = note?.trim() || null;
  const restore = rejectedSerialRestore(row.fromUserId);

  await prisma.$transaction(async (tx) => {
    if (row.quantity && row.typeId && row.items.length === 0) {
      if (row.fromUserId) {
        await releaseHolderReservation(
          tx,
          row.typeId,
          row.fromUserId,
          row.quantity,
        );
      } else {
        await releaseWarehouseReservation(tx, row.typeId, row.quantity);
      }
      await tx.stockBalanceMovement.create({
        data: {
          typeId: row.typeId,
          quantity: row.quantity,
          kind: "decline",
          fromHolderId: row.fromUserId,
          toHolderId: row.toUserId,
          actorUserId: actor.id,
          reasonCode: "assignment_cancelled",
          note: cancelNote,
          refType: "stock_transfer",
          refId: row.id,
        },
      });
    } else {
      for (const item of row.items) {
        const updated = await tx.stockUnit.updateMany({
          where: {
            id: item.unitId,
            status: "in_transit",
            holderUserId: row.toUserId,
          },
          data: restore,
        });
        if (updated.count !== 1) {
          throw errors.conflict(
            `Unit ${item.serialSnapshot} is no longer in transit; refresh and retry`,
          );
        }
        await tx.stockTransferItem.update({
          where: { id: item.id },
          data: {
            decision: "declined",
            decisionNote:
              cancelNote ??
              (isSender
                ? "Assignment cancelled by sender"
                : "Assignment cancelled by office"),
          },
        });
        await tx.stockMovement.create({
          data: {
            unitId: item.unitId,
            type: "decline",
            fromHolderId: row.toUserId,
            toHolderId: restore.holderUserId,
            actorUserId: actor.id,
            reasonCode: "assignment_cancelled",
            note: cancelNote,
            refType: "stock_transfer",
            refId: row.id,
          },
        });
      }
    }

    await tx.stockTransfer.update({
      where: { id: row.id },
      data: {
        status: "cancelled",
        respondedAt: new Date(),
        note: cancelNote || row.note,
      },
    });
    await tx.stockTransferEvent.create({
      data: {
        transferId: row.id,
        type: "cancelled",
        actorUserId: actor.id,
        revision: row.revision,
        note: cancelNote,
        payload: {
          itemCount: row.items.length || row.quantity || 0,
          quantity: row.quantity ?? undefined,
        },
      },
    });
  });

  const full = await loadTransferOrThrow(id);
  await writeAuditLog({
    actorUserId: actor.id,
    action: "stock.assignment_cancel",
    objectType: "stock_transfer",
    objectId: full.id,
    summary: `${actor.name} cancelled pending assignment ${full.id}.`,
    ip: meta?.ip,
    userAgent: meta?.userAgent,
  });
  return toPublicTransfer(full);
}

export async function respondQuantityAssignment(
  id: string,
  input: RespondQuantityAssignmentInput,
  actor: AuthUser,
  meta?: RequestMeta,
) {
  requireStockAccess(actor);
  const row = await loadTransferOrThrow(id);
  assertCanViewTransfer(row, actor);

  if (row.toUserId !== actor.id && !isAdmin(actor)) {
    throw errors.forbidden("Only the assigned holder can respond to this transfer");
  }
  if (row.kind !== "assignment") {
    throw errors.badRequest("Only assignment transfers can be responded to here");
  }
  if (row.status !== "pending") {
    throw errors.badRequest("Transfer is no longer pending");
  }
  if (!row.quantity || !row.typeId || row.items.length > 0) {
    throw errors.badRequest("This is not a quantity assignment");
  }

  const quantity = row.quantity;
  const typeId = row.typeId;

  await prisma.$transaction(async (tx) => {
    if (input.accept) {
      if (row.fromUserId) {
        await releaseHolderReservation(tx, typeId, row.fromUserId, quantity);
        await debitBalance(tx, {
          typeId,
          holderUserId: row.fromUserId,
          quantity,
          kind: "accept",
          actorUserId: actor.id,
          fromHolderId: row.fromUserId,
          toHolderId: row.toUserId,
          reasonCode: "assignment_accepted",
          note: input.note?.trim() || null,
          refType: "stock_transfer",
          refId: row.id,
        });
      } else {
        await releaseWarehouseReservation(tx, typeId, quantity);
        await debitBalance(tx, {
          typeId,
          holderUserId: null,
          quantity,
          kind: "accept",
          actorUserId: actor.id,
          fromHolderId: null,
          toHolderId: row.toUserId,
          reasonCode: "assignment_accepted",
          note: input.note?.trim() || null,
          refType: "stock_transfer",
          refId: row.id,
        });
      }
      await creditBalance(tx, {
        typeId,
        holderUserId: row.toUserId,
        quantity,
        kind: "accept",
        actorUserId: actor.id,
        fromHolderId: row.fromUserId ?? null,
        toHolderId: row.toUserId,
        reasonCode: "assignment_accepted",
        note: input.note?.trim() || null,
        refType: "stock_transfer",
        refId: row.id,
      });
      await tx.stockTransfer.update({
        where: { id: row.id },
        data: {
          status: "accepted",
          respondedAt: new Date(),
          note: input.note?.trim() || row.note,
        },
      });
      await tx.stockTransferEvent.create({
        data: {
          transferId: row.id,
          type: "accepted",
          actorUserId: actor.id,
          revision: row.revision,
          note: input.note?.trim() || null,
          payload: { accepted: quantity, rejected: 0, quantity },
        },
      });
    } else {
      if (row.fromUserId) {
        await releaseHolderReservation(tx, typeId, row.fromUserId, quantity);
      } else {
        await releaseWarehouseReservation(tx, typeId, quantity);
      }
      await tx.stockTransfer.update({
        where: { id: row.id },
        data: {
          status: "declined",
          respondedAt: new Date(),
          note: input.note?.trim() || row.note,
        },
      });
      await tx.stockTransferEvent.create({
        data: {
          transferId: row.id,
          type: "declined",
          actorUserId: actor.id,
          revision: row.revision,
          note: input.note?.trim() || null,
          payload: { accepted: 0, rejected: quantity, quantity },
        },
      });
      await tx.stockBalanceMovement.create({
        data: {
          typeId,
          quantity,
          kind: "decline",
          fromHolderId: row.fromUserId ?? null,
          toHolderId: row.toUserId,
          actorUserId: actor.id,
          reasonCode: "assignment_declined",
          note: input.note?.trim() || null,
          refType: "stock_transfer",
          refId: row.id,
        },
      });
    }
  });

  const full = await loadTransferOrThrow(id);
  await writeAuditLog({
    actorUserId: actor.id,
    action: "stock.transfer_respond",
    objectType: "stock_transfer",
    objectId: full.id,
    summary: `${actor.name} ${input.accept ? "accepted" : "declined"} quantity assignment ${full.id}.`,
    ip: meta?.ip,
    userAgent: meta?.userAgent,
  });
  return toPublicTransfer(full);
}

export async function respondToTransfer(
  id: string,
  input: RespondTransferInput,
  actor: AuthUser,
  meta?: RequestMeta,
) {
  requireStockAccess(actor);
  const row = await loadTransferOrThrow(id);
  assertCanViewTransfer(row, actor);

  if (row.toUserId !== actor.id && !isAdmin(actor)) {
    throw errors.forbidden("Only the assigned holder can respond to this transfer");
  }
  if (row.kind !== "assignment") {
    throw errors.badRequest("Only assignment transfers can be responded to here");
  }
  if (row.status !== "pending") {
    throw errors.badRequest("Transfer is no longer pending");
  }

  // Quantity assignment: no line items — use accept/decline API instead.
  if (row.quantity && row.typeId && row.items.length === 0) {
    throw errors.badRequest(
      "Use the quantity accept/decline endpoint for this assignment",
    );
  }

  const decisionByItem = new Map(
    input.decisions.map((d) => [d.itemId, d] as const),
  );
  if (decisionByItem.size !== row.items.length) {
    throw errors.badRequest("Provide a decision for every line item");
  }
  for (const item of row.items) {
    if (!decisionByItem.has(item.id)) {
      throw errors.badRequest(`Missing decision for serial ${item.serialSnapshot}`);
    }
  }

  await prisma.$transaction(async (tx) => {
    let accepted = 0;
    let rejected = 0;

    for (const item of row.items) {
      const decision = decisionByItem.get(item.id)!;
      const itemDecision = decision.decision as StockTransferItemDecision;
      await tx.stockTransferItem.update({
        where: { id: item.id },
        data: {
          decision: itemDecision,
          decisionNote: decision.note?.trim() || null,
        },
      });

      if (itemDecision === "accepted") {
        accepted += 1;
        const updated = await tx.stockUnit.updateMany({
          where: {
            id: item.unitId,
            status: "in_transit",
            holderUserId: row.toUserId,
          },
          data: { status: "with_holder" },
        });
        if (updated.count !== 1) {
          throw errors.conflict(
            `Unit ${item.serialSnapshot} is no longer in transit; retry`,
          );
        }
        await tx.stockMovement.create({
          data: {
            unitId: item.unitId,
            type: "accept",
            fromHolderId: row.toUserId,
            toHolderId: row.toUserId,
            actorUserId: actor.id,
            reasonCode: "assignment_accepted",
            note: decision.note?.trim() || input.note?.trim() || null,
            refType: "stock_transfer",
            refId: row.id,
          },
        });
      } else {
        rejected += 1;
        const restore = rejectedSerialRestore(row.fromUserId);
        const updated = await tx.stockUnit.updateMany({
          where: {
            id: item.unitId,
            status: "in_transit",
            holderUserId: row.toUserId,
          },
          data: restore,
        });
        if (updated.count !== 1) {
          throw errors.conflict(
            `Unit ${item.serialSnapshot} is no longer in transit; retry`,
          );
        }
        await tx.stockMovement.create({
          data: {
            unitId: item.unitId,
            type: "decline",
            fromHolderId: row.toUserId,
            toHolderId: restore.holderUserId,
            actorUserId: actor.id,
            reasonCode:
              itemDecision === "missing"
                ? "assignment_missing"
                : itemDecision === "wrong"
                  ? "assignment_wrong"
                  : "assignment_declined",
            note: decision.note?.trim() || input.note?.trim() || null,
            refType: "stock_transfer",
            refId: row.id,
          },
        });
      }
    }

    let status: StockTransferStatus = "declined";
    if (accepted > 0 && rejected === 0) status = "accepted";
    else if (accepted > 0 && rejected > 0) status = "partially_accepted";

    await tx.stockTransfer.update({
      where: { id: row.id },
      data: {
        status,
        respondedAt: new Date(),
        note: input.note?.trim() || row.note,
      },
    });

    await tx.stockTransferEvent.create({
      data: {
        transferId: row.id,
        type: status === "accepted" ? "accepted" : status === "declined" ? "declined" : "partially_accepted",
        actorUserId: actor.id,
        revision: row.revision,
        note: input.note?.trim() || null,
        payload: { accepted, rejected },
      },
    });
  });

  const full = await loadTransferOrThrow(id);
  await writeAuditLog({
    actorUserId: actor.id,
    action: "stock.transfer_respond",
    objectType: "stock_transfer",
    objectId: full.id,
    summary: `${actor.name} responded to assignment ${full.id} (${full.status}).`,
    ip: meta?.ip,
    userAgent: meta?.userAgent,
  });

  return toPublicTransfer(full);
}

export async function getHolderBreakdown(actor: AuthUser) {
  requireAdmin(actor);

  const holders = await prisma.user.findMany({
    where: {
      role: { in: HOLDER_ROLES },
      status: "active",
    },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      workingDistrict: true,
    },
    orderBy: [{ name: "asc" }],
  });

  const holderIds = holders.map((h) => h.id);
  const types = await prisma.stockItemType.findMany({
    where: { enabled: true },
    select: {
      id: true,
      key: true,
      label: true,
      trackingMode: true,
      sortOrder: true,
    },
    orderBy: [{ sortOrder: "asc" }, { label: "asc" }],
  });
  const typeById = new Map(types.map((t) => [t.id, t]));

  const grouped = await prisma.stockUnit.groupBy({
    by: ["holderUserId", "status", "typeId"],
    where: {
      holderUserId: { in: holderIds },
      status: { in: ["with_holder", "in_transit"] },
    },
    _count: { _all: true },
  });

  const pendingCounts = await prisma.stockTransfer.groupBy({
    by: ["toUserId"],
    where: {
      kind: "assignment",
      status: "pending",
      toUserId: { in: holderIds },
    },
    _count: { _all: true },
  });
  const pendingMap = new Map(
    pendingCounts.map((row) => [row.toUserId, row._count._all]),
  );

  const qtyBalances = await prisma.stockBalance.findMany({
    where: {
      holderUserId: { in: holderIds },
      quantity: { gt: 0 },
      type: { trackingMode: "quantity" },
    },
    select: { holderUserId: true, typeId: true, quantity: true },
  });

  // Pending quantity assignments are reserved at warehouse, not yet on the
  // holder — surface them via pendingAssignments + optional in_transit note.
  const pendingQty = await prisma.stockTransfer.findMany({
    where: {
      kind: "assignment",
      status: "pending",
      toUserId: { in: holderIds },
      quantity: { not: null },
      typeId: { not: null },
    },
    select: { toUserId: true, typeId: true, quantity: true },
  });

  type TypeCounts = {
    typeKey: string;
    typeLabel: string;
    trackingMode: "serialized" | "quantity";
    withHolder: number;
    inTransit: number;
  };

  return holders.map((holder) => {
    const byTypeMap = new Map<string, TypeCounts>();
    const ensureType = (typeId: string) => {
      const type = typeById.get(typeId);
      if (!type) return null;
      let row = byTypeMap.get(type.key);
      if (!row) {
        row = {
          typeKey: type.key,
          typeLabel: type.label,
          trackingMode: type.trackingMode,
          withHolder: 0,
          inTransit: 0,
        };
        byTypeMap.set(type.key, row);
      }
      return row;
    };

    const byStatus: Record<string, number> = {
      with_holder: 0,
      in_transit: 0,
      sold: 0,
      returned_by_customer: 0,
      damaged: 0,
    };

    for (const row of grouped) {
      if (row.holderUserId !== holder.id) continue;
      const typeRow = ensureType(row.typeId);
      if (!typeRow) continue;
      if (row.status === "with_holder") {
        typeRow.withHolder += row._count._all;
        byStatus.with_holder += row._count._all;
      } else if (row.status === "in_transit") {
        typeRow.inTransit += row._count._all;
        byStatus.in_transit += row._count._all;
      }
    }

    for (const bal of qtyBalances) {
      if (bal.holderUserId !== holder.id) continue;
      const typeRow = ensureType(bal.typeId);
      if (!typeRow) continue;
      typeRow.withHolder += bal.quantity;
      byStatus.with_holder += bal.quantity;
    }

    for (const row of pendingQty) {
      if (row.toUserId !== holder.id || !row.typeId) continue;
      const typeRow = ensureType(row.typeId);
      if (!typeRow) continue;
      typeRow.inTransit += row.quantity ?? 0;
      byStatus.in_transit += row.quantity ?? 0;
    }

    const byType = [...byTypeMap.values()].sort((a, b) =>
      a.typeLabel.localeCompare(b.typeLabel),
    );
    const withHolder = byStatus.with_holder;
    const inTransit = byStatus.in_transit;

    return {
      holder: {
        id: holder.id,
        name: holder.name,
        email: holder.email,
        role: holder.role,
        workingDistrict: holder.workingDistrict ?? undefined,
      },
      // Accepted on-hand only — pending assignments stay in in_transit.
      total: withHolder,
      byStatus: {
        in_transit: inTransit,
        with_holder: withHolder,
        sold: 0,
        returned_by_customer: 0,
        damaged: 0,
      },
      byType,
      pendingAssignments: pendingMap.get(holder.id) ?? 0,
    };
  });
}

/**
 * Current holdings for one TC/COA, including SIM quantity pools.
 * Used by the admin user profile so SIMs are visible without serial rows.
 */
export async function getHolderOverview(actor: AuthUser, holderUserId: string) {
  requireAdmin(actor);

  const holder = await prisma.user.findFirst({
    where: { id: holderUserId, role: { in: HOLDER_ROLES } },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      workingDistrict: true,
      status: true,
    },
  });
  if (!holder) throw errors.notFound("Holder not found");

  const types = await prisma.stockItemType.findMany({
    where: { enabled: true },
    select: {
      id: true,
      key: true,
      label: true,
      trackingMode: true,
      sortOrder: true,
    },
    orderBy: [{ sortOrder: "asc" }, { label: "asc" }],
  });
  const typeById = new Map(types.map((t) => [t.id, t]));

  const grouped = await prisma.stockUnit.groupBy({
    by: ["status", "typeId"],
    where: {
      holderUserId,
      status: { in: ["with_holder", "in_transit"] },
    },
    _count: { _all: true },
  });

  const pendingAssignments = await prisma.stockTransfer.count({
    where: {
      kind: "assignment",
      status: "pending",
      toUserId: holderUserId,
    },
  });

  const qtyBalances = await prisma.stockBalance.findMany({
    where: {
      holderUserId,
      quantity: { gt: 0 },
      type: { trackingMode: "quantity" },
    },
    select: {
      typeId: true,
      quantity: true,
      reservedQuantity: true,
      type: { select: { id: true, key: true, label: true } },
    },
  });

  const pendingQty = await prisma.stockTransfer.findMany({
    where: {
      kind: "assignment",
      status: "pending",
      toUserId: holderUserId,
      quantity: { not: null },
      typeId: { not: null },
    },
    select: { typeId: true, quantity: true },
  });

  type TypeCounts = {
    typeKey: string;
    typeLabel: string;
    trackingMode: "serialized" | "quantity";
    withHolder: number;
    inTransit: number;
  };
  const byTypeMap = new Map<string, TypeCounts>();
  const ensureType = (typeId: string) => {
    const type = typeById.get(typeId);
    if (!type) return null;
    let row = byTypeMap.get(type.key);
    if (!row) {
      row = {
        typeKey: type.key,
        typeLabel: type.label,
        trackingMode: type.trackingMode,
        withHolder: 0,
        inTransit: 0,
      };
      byTypeMap.set(type.key, row);
    }
    return row;
  };

  const byStatus: Record<string, number> = {
    with_holder: 0,
    in_transit: 0,
  };

  for (const row of grouped) {
    const typeRow = ensureType(row.typeId);
    if (!typeRow) continue;
    if (row.status === "with_holder") {
      typeRow.withHolder += row._count._all;
      byStatus.with_holder += row._count._all;
    } else if (row.status === "in_transit") {
      typeRow.inTransit += row._count._all;
      byStatus.in_transit += row._count._all;
    }
  }

  const quantityBalances = qtyBalances.map((bal) => {
    const available = Math.max(0, bal.quantity - bal.reservedQuantity);
    const typeRow = ensureType(bal.typeId);
    if (typeRow) {
      typeRow.withHolder += available;
      byStatus.with_holder += available;
    }
    return {
      type: bal.type,
      quantity: available,
    };
  });

  for (const row of pendingQty) {
    if (!row.typeId) continue;
    const typeRow = ensureType(row.typeId);
    if (!typeRow) continue;
    const qty = row.quantity ?? 0;
    typeRow.inTransit += qty;
    byStatus.in_transit += qty;
  }

  return {
    holder: {
      id: holder.id,
      name: holder.name,
      email: holder.email,
      role: holder.role,
      workingDistrict: holder.workingDistrict ?? undefined,
      status: holder.status,
    },
    total: byStatus.with_holder,
    byStatus: {
      in_transit: byStatus.in_transit,
      with_holder: byStatus.with_holder,
    },
    byType: [...byTypeMap.values()].sort((a, b) =>
      a.typeLabel.localeCompare(b.typeLabel),
    ),
    pendingAssignments,
    quantityBalances,
  };
}

/** Paginated unsold units for one holder (Admin/Ops holders workspace). */
export async function listHolderUnits(
  actor: AuthUser,
  holderUserId: string,
  query: HolderUnitsQuery,
) {
  requireAdmin(actor);

  const holder = await prisma.user.findFirst({
    where: { id: holderUserId, role: { in: HOLDER_ROLES } },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      workingDistrict: true,
      status: true,
    },
  });
  if (!holder) throw errors.notFound("Holder not found");

  const page = query.page;
  const pageSize = query.pageSize;
  const statusFilter = query.status;

  const where: Prisma.StockUnitWhereInput = {
    holderUserId,
  };
  if (statusFilter === "with_holder") {
    where.status = "with_holder";
  } else if (statusFilter === "in_transit") {
    where.status = "in_transit";
  } else {
    where.status = { in: ["with_holder", "in_transit"] };
  }
  if (query.typeKey) where.type = { key: query.typeKey };
  if (query.search?.trim()) {
    where.serial = { contains: query.search.trim(), mode: "insensitive" };
  }

  const skip = (page - 1) * pageSize;
  const [total, rows] = await Promise.all([
    prisma.stockUnit.count({ where }),
    prisma.stockUnit.findMany({
      where,
      include: {
        type: { select: { id: true, key: true, label: true } },
      },
      orderBy: [{ updatedAt: "desc" }, { serial: "asc" }],
      skip,
      take: pageSize,
    }),
  ]);

  return {
    holder: {
      id: holder.id,
      name: holder.name,
      email: holder.email,
      role: holder.role,
      workingDistrict: holder.workingDistrict ?? undefined,
      status: holder.status,
    },
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
    data: rows.map((row) => {
      const attrs =
        row.attributes &&
        typeof row.attributes === "object" &&
        !Array.isArray(row.attributes)
          ? (row.attributes as Record<string, unknown>)
          : null;
      return {
        id: row.id,
        serial: row.serial,
        status: row.status,
        type: row.type,
        attributes: attrs,
        brand:
          typeof attrs?.brand === "string" ? attrs.brand : undefined,
        model:
          typeof attrs?.model === "string" ? attrs.model : undefined,
        attributeLabel: formatAttributeLabel(attrs ?? undefined),
        heldSince: row.updatedAt.toISOString(),
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      };
    }),
  };
}
