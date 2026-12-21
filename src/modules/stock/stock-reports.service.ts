import type { Prisma, StockUnitStatus } from "@prisma/client";
import { env } from "../../config/env.js";
import { writeAuditLog } from "../../lib/audit.js";
import { errors } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { stockDigestEmail } from "../../lib/email-templates.js";
import { sendMail } from "../../lib/mailer.js";
import { prisma } from "../../lib/prisma.js";
import type { AuthUser } from "../../types/express.js";
import { formatAttributeLabel } from "./stock-attributes.js";
import type { AgingQuery, ExportQuery, SalesReportQuery } from "./stock.schemas.js";

type RequestMeta = { ip?: string; userAgent?: string };

function requireAdmin(actor: AuthUser) {
  if (actor.role !== "ADMIN" && actor.role !== "OPERATIONS_MANAGER") {
    throw errors.forbidden(
      "Only Admin or Operations Manager can view stock reports",
    );
  }
}

const STATUS_ORDER: StockUnitStatus[] = [
  "in_warehouse",
  "in_transit",
  "with_holder",
  "sold",
  "returned_by_customer",
  "damaged",
  "returned_to_supplier",
  "written_off",
];

const STATUS_LABEL: Record<StockUnitStatus, string> = {
  in_warehouse: "In warehouse",
  in_transit: "In transit",
  with_holder: "With field holders",
  sold: "With clients",
  replaced_out: "Replaced out",
  returned_by_customer: "Returned by customer",
  damaged: "Faulty / damaged",
  returned_to_supplier: "Returned to supplier",
  written_off: "Deactivated",
};

function compositionFromCounts(
  counts: Map<StockUnitStatus, number>,
  total: number,
) {
  const rows: Array<{
    status: StockUnitStatus;
    label: string;
    count: number;
    percent: number;
  }> = [];
  for (const status of STATUS_ORDER) {
    const count = counts.get(status) ?? 0;
    if (count === 0) continue;
    rows.push({
      status,
      label: STATUS_LABEL[status],
      count,
      percent: total > 0 ? Math.round((count / total) * 1000) / 10 : 0,
    });
  }
  return rows;
}

function csvEscape(value: string | number | null | undefined): string {
  const raw = value == null ? "" : String(value);
  if (/[",\n\r]/.test(raw)) return `"${raw.replace(/"/g, '""')}"`;
  return raw;
}

function toCsv(headers: string[], rows: Array<Array<string | number | null | undefined>>) {
  return [headers.map(csvEscape).join(",")]
    .concat(rows.map((row) => row.map(csvEscape).join(",")))
    .join("\n");
}

function daysBetween(from: Date, to: Date) {
  return Math.floor((to.getTime() - from.getTime()) / (24 * 60 * 60 * 1000));
}

export async function getReportsWorkspace(actor: AuthUser, agingDays = 30) {
  requireAdmin(actor);

  const [
    overviewGrouped,
    warehouseByType,
    types,
    openReturns,
    declinedAssignments,
    flaggedItems,
    damagedUnits,
  ] = await Promise.all([
    prisma.stockUnit.groupBy({
      by: ["status"],
      _count: { _all: true },
    }),
    prisma.stockUnit.groupBy({
      by: ["typeId"],
      where: { status: "in_warehouse" },
      _count: { _all: true },
    }),
    prisma.stockItemType.findMany({
      where: { enabled: true },
      orderBy: [{ sortOrder: "asc" }, { label: "asc" }],
    }),
    prisma.stockTransfer.count({
      where: { kind: "return", status: { in: ["draft", "pending"] } },
    }),
    prisma.stockTransfer.count({
      where: {
        kind: "assignment",
        status: { in: ["declined", "partially_accepted"] },
      },
    }),
    prisma.stockTransferItem.count({
      where: {
        decision: { in: ["missing", "wrong"] },
        transfer: {
          OR: [
            { kind: "assignment", status: { in: ["declined", "partially_accepted", "accepted"] } },
            { kind: "return", status: { in: ["pending", "partially_accepted", "accepted", "declined"] } },
          ],
        },
      },
    }),
    prisma.stockUnit.count({ where: { status: "damaged" } }),
  ]);

  const byStatus: Record<string, number> = {};
  let total = 0;
  for (const row of overviewGrouped) {
    byStatus[row.status] = row._count._all;
    total += row._count._all;
  }

  const warehouseMap = new Map(
    warehouseByType.map((row) => [row.typeId, row._count._all]),
  );
  const lowStock = types
    .map((type) => {
      const inWarehouse = warehouseMap.get(type.id) ?? 0;
      return {
        type: { id: type.id, key: type.key, label: type.label },
        inWarehouse,
        threshold: type.lowStockThreshold,
        isLow: inWarehouse <= type.lowStockThreshold,
      };
    })
    .filter((row) => row.isLow);

  const aging = await getAgingReport(actor, { days: agingDays });

  return {
    total,
    byStatus: {
      in_warehouse: byStatus.in_warehouse ?? 0,
      in_transit: byStatus.in_transit ?? 0,
      with_holder: byStatus.with_holder ?? 0,
      sold: byStatus.sold ?? 0,
      returned_by_customer: byStatus.returned_by_customer ?? 0,
      damaged: byStatus.damaged ?? 0,
      returned_to_supplier: byStatus.returned_to_supplier ?? 0,
      written_off: byStatus.written_off ?? 0,
    },
    agingDays,
    agingCount: aging.total,
    lowStockCount: lowStock.length,
    lowStock,
    discrepancies: {
      openReturns,
      declinedAssignments,
      flaggedItems,
      damagedUnits,
      total: openReturns + declinedAssignments + flaggedItems + damagedUnits,
    },
  };
}

/**
 * Unified catalog report: every device type with status composition,
 * plus brand/model breakdown for attributed units (smartphones).
 */
export async function getCatalogReport(actor: AuthUser) {
  requireAdmin(actor);

  const [statusGrouped, typeGrouped, types, attributed] = await Promise.all([
    prisma.stockUnit.groupBy({
      by: ["status"],
      _count: { _all: true },
    }),
    prisma.stockUnit.groupBy({
      by: ["typeId", "status"],
      _count: { _all: true },
    }),
    prisma.stockItemType.findMany({
      orderBy: [{ sortOrder: "asc" }, { label: "asc" }],
    }),
    prisma.stockUnit.findMany({
      select: {
        typeId: true,
        status: true,
        attributes: true,
      },
    }),
  ]);

  const byStatusMap = new Map<StockUnitStatus, number>();
  let total = 0;
  for (const row of statusGrouped) {
    byStatusMap.set(row.status, row._count._all);
    total += row._count._all;
  }

  const typeById = new Map(types.map((t) => [t.id, t]));
  const typeStatus = new Map<string, Map<StockUnitStatus, number>>();
  const typeTotals = new Map<string, number>();
  for (const row of typeGrouped) {
    typeTotals.set(
      row.typeId,
      (typeTotals.get(row.typeId) ?? 0) + row._count._all,
    );
    let map = typeStatus.get(row.typeId);
    if (!map) {
      map = new Map();
      typeStatus.set(row.typeId, map);
    }
    map.set(row.status, row._count._all);
  }

  const byType = types
    .map((type) => {
      const typeTotal = typeTotals.get(type.id) ?? 0;
      const counts = typeStatus.get(type.id) ?? new Map();
      return {
        type: { id: type.id, key: type.key, label: type.label },
        enabled: type.enabled,
        total: typeTotal,
        composition: compositionFromCounts(counts, typeTotal),
      };
    })
    .filter((row) => row.enabled || row.total > 0);

  const attrStatus = new Map<string, Map<StockUnitStatus, number>>();
  const attrMeta = new Map<
    string,
    { typeId: string; brand?: string; model?: string; label: string }
  >();

  for (const unit of attributed) {
    const attrs =
      unit.attributes &&
      typeof unit.attributes === "object" &&
      !Array.isArray(unit.attributes)
        ? (unit.attributes as Record<string, unknown>)
        : null;
    const label = formatAttributeLabel(attrs);
    if (!label) continue;
    const brand =
      typeof attrs?.brand === "string" ? attrs.brand.trim() : undefined;
    const model =
      typeof attrs?.model === "string" ? attrs.model.trim() : undefined;
    const category =
      typeof attrs?.category === "string" ? attrs.category.trim() : undefined;
    const key = `${unit.typeId}::${brand ?? ""}::${model ?? ""}::${category ?? ""}`;
    if (!attrMeta.has(key)) {
      attrMeta.set(key, { typeId: unit.typeId, brand, model, label });
    }
    let map = attrStatus.get(key);
    if (!map) {
      map = new Map();
      attrStatus.set(key, map);
    }
    map.set(unit.status, (map.get(unit.status) ?? 0) + 1);
  }

  const byAttribute = [...attrMeta.entries()]
    .map(([key, meta]) => {
      const type = typeById.get(meta.typeId);
      if (!type) return null;
      const counts = attrStatus.get(key) ?? new Map();
      let attrTotal = 0;
      for (const n of counts.values()) attrTotal += n;
      return {
        type: { id: type.id, key: type.key, label: type.label },
        brand: meta.brand,
        model: meta.model,
        label: meta.label,
        total: attrTotal,
        composition: compositionFromCounts(counts, attrTotal),
      };
    })
    .filter((row): row is NonNullable<typeof row> => Boolean(row))
    .sort((a, b) => {
      const typeCmp = a.type.label.localeCompare(b.type.label);
      if (typeCmp !== 0) return typeCmp;
      return a.label.localeCompare(b.label);
    });

  return {
    total,
    composition: compositionFromCounts(byStatusMap, total),
    byType,
    byAttribute,
  };
}

export async function getAgingReport(actor: AuthUser, query: AgingQuery) {
  requireAdmin(actor);
  const now = new Date();
  const cutoff = new Date(now.getTime() - query.days * 24 * 60 * 60 * 1000);
  const statuses: StockUnitStatus[] = query.status
    ? [query.status]
    : ["with_holder", "in_transit", "returned_by_customer"];

  const units = await prisma.stockUnit.findMany({
    where: {
      status: { in: statuses },
      holderUserId: { not: null },
      updatedAt: { lte: cutoff },
    },
    include: {
      type: { select: { id: true, key: true, label: true } },
      holder: { select: { id: true, name: true, email: true, role: true } },
      movements: {
        where: { type: { in: ["accept", "assign", "customer_return"] } },
        orderBy: { createdAt: "desc" },
        take: 1,
      },
    },
    orderBy: [{ updatedAt: "asc" }],
    take: 500,
  });

  const rows = units
    .map((unit) => {
      const heldSince = unit.movements[0]?.createdAt ?? unit.updatedAt;
      const ageDays = daysBetween(heldSince, now);
      return {
        id: unit.id,
        serial: unit.serial,
        status: unit.status,
        condition: unit.condition ?? undefined,
        type: unit.type,
        holder: unit.holder,
        heldSince: heldSince.toISOString(),
        ageDays,
      };
    })
    .filter((row) => row.ageDays >= query.days)
    .sort((a, b) => b.ageDays - a.ageDays);

  return {
    days: query.days,
    total: rows.length,
    rows,
  };
}

export async function getLowStockReport(actor: AuthUser) {
  requireAdmin(actor);
  const types = await prisma.stockItemType.findMany({
    where: { enabled: true },
    orderBy: [{ sortOrder: "asc" }, { label: "asc" }],
  });
  const warehouse = await prisma.stockUnit.groupBy({
    by: ["typeId"],
    where: { status: "in_warehouse" },
    _count: { _all: true },
  });
  const map = new Map(warehouse.map((row) => [row.typeId, row._count._all]));

  const rows = types.map((type) => {
    const inWarehouse = map.get(type.id) ?? 0;
    return {
      type: { id: type.id, key: type.key, label: type.label },
      inWarehouse,
      threshold: type.lowStockThreshold,
      isLow: inWarehouse <= type.lowStockThreshold,
      deficit: Math.max(0, type.lowStockThreshold - inWarehouse),
    };
  });

  return {
    totalTypes: rows.length,
    lowCount: rows.filter((r) => r.isLow).length,
    rows,
  };
}

export async function getDiscrepancies(actor: AuthUser) {
  requireAdmin(actor);

  const [declinedAssignments, openReturns, flaggedItems, damagedUnits] =
    await Promise.all([
      prisma.stockTransfer.findMany({
        where: {
          kind: "assignment",
          status: { in: ["declined", "partially_accepted"] },
        },
        include: {
          toUser: { select: { id: true, name: true, email: true, role: true } },
          createdBy: { select: { id: true, name: true, email: true } },
          items: {
            where: { decision: { in: ["missing", "wrong", "declined"] } },
            take: 20,
          },
        },
        orderBy: { updatedAt: "desc" },
        take: 100,
      }),
      prisma.stockTransfer.findMany({
        where: { kind: "return", status: { in: ["draft", "pending"] } },
        include: {
          fromUser: {
            select: { id: true, name: true, email: true, role: true },
          },
          createdBy: { select: { id: true, name: true, email: true } },
          items: { take: 20 },
        },
        orderBy: { updatedAt: "desc" },
        take: 100,
      }),
      prisma.stockTransferItem.findMany({
        where: {
          decision: { in: ["missing", "wrong"] },
        },
        include: {
          transfer: {
            select: {
              id: true,
              kind: true,
              status: true,
              updatedAt: true,
            },
          },
          unit: {
            select: {
              id: true,
              serial: true,
              status: true,
              type: { select: { key: true, label: true } },
            },
          },
        },
        orderBy: { updatedAt: "desc" },
        take: 200,
      }),
      prisma.stockUnit.findMany({
        where: { status: "damaged" },
        include: {
          type: { select: { id: true, key: true, label: true } },
          holder: {
            select: { id: true, name: true, email: true, role: true },
          },
        },
        orderBy: { updatedAt: "desc" },
        take: 100,
      }),
    ]);

  return {
    declinedAssignments: declinedAssignments.map((row) => ({
      id: row.id,
      status: row.status,
      toUser: row.toUser,
      createdBy: row.createdBy,
      reasonCode: row.reasonCode ?? undefined,
      note: row.note ?? undefined,
      flaggedItemCount: row.items.length,
      updatedAt: row.updatedAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
    })),
    openReturns: openReturns.map((row) => ({
      id: row.id,
      status: row.status,
      revision: row.revision,
      fromUser: row.fromUser,
      createdBy: row.createdBy,
      reasonCode: row.reasonCode ?? undefined,
      itemCount: row.items.length,
      updatedAt: row.updatedAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
    })),
    flaggedSerials: flaggedItems.map((item) => ({
      itemId: item.id,
      decision: item.decision,
      decisionNote: item.decisionNote ?? undefined,
      serial: item.serialSnapshot,
      typeKey: item.typeKeySnapshot,
      typeLabel: item.typeLabelSnapshot,
      transfer: item.transfer,
      unit: item.unit,
      updatedAt: item.updatedAt.toISOString(),
    })),
    damagedUnits: damagedUnits.map((unit) => ({
      id: unit.id,
      serial: unit.serial,
      condition: unit.condition ?? undefined,
      notes: unit.notes ?? undefined,
      type: unit.type,
      holder: unit.holder,
      updatedAt: unit.updatedAt.toISOString(),
    })),
  };
}

export async function exportStockCsv(actor: AuthUser, query: ExportQuery) {
  requireAdmin(actor);

  if (query.kind === "by_holder") {
    const units = await prisma.stockUnit.findMany({
      where: {
        holderUserId: query.holderUserId || { not: null },
        ...(query.typeKey ? { type: { key: query.typeKey } } : {}),
        ...(query.status ? { status: query.status } : {}),
      },
      include: {
        type: true,
        holder: { select: { name: true, email: true, role: true } },
      },
      orderBy: [{ holderUserId: "asc" }, { serial: "asc" }],
      take: 10_000,
    });

    const csv = toCsv(
      [
        "holder_name",
        "holder_email",
        "holder_role",
        "type",
        "serial",
        "status",
        "condition",
        "updated_at",
      ],
      units.map((u) => [
        u.holder?.name,
        u.holder?.email,
        u.holder?.role,
        u.type.label,
        u.serial,
        u.status,
        u.condition,
        u.updatedAt.toISOString(),
      ]),
    );
    return {
      filename: `stock-by-holder-${new Date().toISOString().slice(0, 10)}.csv`,
      csv,
    };
  }

  if (query.kind === "movements") {
    const since = query.days
      ? new Date(Date.now() - query.days * 24 * 60 * 60 * 1000)
      : undefined;
    const movements = await prisma.stockMovement.findMany({
      where: since ? { createdAt: { gte: since } } : undefined,
      include: {
        unit: {
          include: { type: true },
        },
        actor: { select: { name: true, email: true } },
      },
      orderBy: { createdAt: "desc" },
      take: 20_000,
    });

    const csv = toCsv(
      [
        "created_at",
        "type",
        "serial",
        "device_type",
        "from_holder_id",
        "to_holder_id",
        "actor",
        "reason_code",
        "note",
        "ref_type",
        "ref_id",
      ],
      movements.map((m) => [
        m.createdAt.toISOString(),
        m.type,
        m.unit.serial,
        m.unit.type.label,
        m.fromHolderId,
        m.toHolderId,
        m.actor.name,
        m.reasonCode,
        m.note,
        m.refType,
        m.refId,
      ]),
    );
    return {
      filename: `stock-movements-${new Date().toISOString().slice(0, 10)}.csv`,
      csv,
    };
  }

  if (query.kind === "catalog") {
    const catalog = await getCatalogReport(actor);
    const rows: Array<Array<string | number | null | undefined>> = [];
    for (const group of catalog.byType) {
      for (const row of group.composition) {
        rows.push([
          group.type.label,
          group.type.key,
          "",
          "",
          row.status,
          row.label,
          row.count,
          row.percent,
          group.total,
        ]);
      }
    }
    for (const group of catalog.byAttribute) {
      for (const row of group.composition) {
        rows.push([
          group.type.label,
          group.type.key,
          group.brand ?? "",
          group.model ?? "",
          row.status,
          row.label,
          row.count,
          row.percent,
          group.total,
        ]);
      }
    }
    const csv = toCsv(
      [
        "type",
        "type_key",
        "brand",
        "model",
        "status",
        "status_label",
        "count",
        "percent",
        "group_total",
      ],
      rows,
    );
    return {
      filename: `stock-catalog-${new Date().toISOString().slice(0, 10)}.csv`,
      csv,
    };
  }

  if (query.kind === "intake_batches") {
    const where: Prisma.StockUnitWhereInput = {
      intakeBatchId: query.batchId ? query.batchId : { not: null },
      ...(query.typeKey ? { type: { key: query.typeKey } } : {}),
      ...(query.status ? { status: query.status } : {}),
    };
    const units = await prisma.stockUnit.findMany({
      where,
      include: {
        type: true,
        holder: { select: { name: true, email: true, role: true } },
        intakeBatch: {
          select: {
            id: true,
            label: true,
            supplierRef: true,
            receivedAt: true,
          },
        },
      },
      orderBy: [
        { intakeBatch: { receivedAt: "desc" } },
        { type: { sortOrder: "asc" } },
        { serial: "asc" },
      ],
      take: 20_000,
    });

    const csv = toCsv(
      [
        "batch_id",
        "batch_label",
        "supplier_ref",
        "received_at",
        "type",
        "type_key",
        "brand",
        "model",
        "serial",
        "status",
        "holder_name",
        "holder_email",
        "condition",
        "notes",
      ],
      units.map((u) => {
        const attrs =
          u.attributes &&
          typeof u.attributes === "object" &&
          !Array.isArray(u.attributes)
            ? (u.attributes as Record<string, unknown>)
            : {};
        return [
          u.intakeBatch?.id,
          u.intakeBatch?.label,
          u.intakeBatch?.supplierRef,
          u.intakeBatch?.receivedAt.toISOString(),
          u.type.label,
          u.type.key,
          typeof attrs.brand === "string" ? attrs.brand : "",
          typeof attrs.model === "string" ? attrs.model : "",
          u.serial,
          u.status,
          u.holder?.name,
          u.holder?.email,
          u.condition,
          u.notes,
        ];
      }),
    );
    return {
      filename: `stock-intake-batches-${new Date().toISOString().slice(0, 10)}.csv`,
      csv,
    };
  }

  // units / global stock
  const where: Prisma.StockUnitWhereInput = {};
  if (query.typeKey) where.type = { key: query.typeKey };
  if (query.status) where.status = query.status;
  if (query.holderUserId) where.holderUserId = query.holderUserId;

  const units = await prisma.stockUnit.findMany({
    where,
    include: {
      type: true,
      holder: { select: { name: true, email: true, role: true } },
      intakeBatch: { select: { id: true, label: true } },
    },
    orderBy: [{ type: { sortOrder: "asc" } }, { serial: "asc" }],
    take: 20_000,
  });

  const csv = toCsv(
    [
      "type",
      "type_key",
      "serial",
      "status",
      "intake_batch_id",
      "intake_batch_label",
      "holder_name",
      "holder_email",
      "condition",
      "notes",
      "created_at",
      "updated_at",
    ],
    units.map((u) => [
      u.type.label,
      u.type.key,
      u.serial,
      u.status,
      u.intakeBatch?.id,
      u.intakeBatch?.label,
      u.holder?.name,
      u.holder?.email,
      u.condition,
      u.notes,
      u.createdAt.toISOString(),
      u.updatedAt.toISOString(),
    ]),
  );

  return {
    filename: `stock-units-${new Date().toISOString().slice(0, 10)}.csv`,
    csv,
  };
}

/** Manual admin digest of stock health (optional Phase 6). */
export async function sendStockDigest(
  actor: AuthUser,
  meta?: RequestMeta,
) {
  requireAdmin(actor);
  const workspace = await getReportsWorkspace(actor, 30);
  const lowStock = await getLowStockReport(actor);

  const admins = await prisma.user.findMany({
    where: { role: "ADMIN", status: "active" },
    select: { id: true, name: true, email: true },
  });
  if (admins.length === 0) {
    throw errors.badRequest("No active admins to notify");
  }

  const lowLines = lowStock.rows
    .filter((r) => r.isLow)
    .map(
      (r) =>
        `- ${r.type.label}: ${r.inWarehouse} in warehouse (threshold ${r.threshold})`,
    )
    .join("\n");

  const text = [
    "SAMU stock digest",
    "",
    `Total units: ${workspace.total}`,
    `In warehouse: ${workspace.byStatus.in_warehouse}`,
    `In transit: ${workspace.byStatus.in_transit}`,
    `With holders: ${workspace.byStatus.with_holder}`,
    `Aging (≥30 days): ${workspace.agingCount}`,
    `Low-stock types: ${workspace.lowStockCount}`,
    `Discrepancies: ${workspace.discrepancies.total}`,
    `  Open returns: ${workspace.discrepancies.openReturns}`,
    `  Declined assignments: ${workspace.discrepancies.declinedAssignments}`,
    `  Flagged items: ${workspace.discrepancies.flaggedItems}`,
    `  Damaged units: ${workspace.discrepancies.damagedUnits}`,
    "",
    "Low stock:",
    lowLines || "- None",
    "",
    `Open reports: ${env.FRONTEND_ORIGIN}/inventory/reports`,
    "",
    "— Solektra / SAMU",
  ].join("\n");

  const subject = `SAMU stock digest — ${workspace.discrepancies.total} discrepancies, ${workspace.lowStockCount} low-stock`;
  const summaryRows = [
    { label: "Total units", value: String(workspace.total) },
    { label: "In warehouse", value: String(workspace.byStatus.in_warehouse) },
    { label: "In transit", value: String(workspace.byStatus.in_transit) },
    { label: "With holders", value: String(workspace.byStatus.with_holder) },
    { label: "Aging (≥30 days)", value: String(workspace.agingCount) },
    { label: "Low-stock types", value: String(workspace.lowStockCount) },
    { label: "Discrepancies", value: String(workspace.discrepancies.total) },
    {
      label: "Open returns",
      value: String(workspace.discrepancies.openReturns),
    },
    {
      label: "Declined assignments",
      value: String(workspace.discrepancies.declinedAssignments),
    },
    {
      label: "Flagged items",
      value: String(workspace.discrepancies.flaggedItems),
    },
    {
      label: "Damaged units",
      value: String(workspace.discrepancies.damagedUnits),
    },
  ];

  let delivered = 0;
  for (const admin of admins) {
    try {
      const result = await sendMail(
        stockDigestEmail({
          to: admin.email,
          adminName: admin.name,
          subject,
          textBody: text,
          reportsUrl: `${env.FRONTEND_ORIGIN}/inventory/reports`,
          summaryRows,
        }),
      );
      if (result.delivered) delivered += 1;
    } catch (error) {
      logger.warn(
        { err: error, email: admin.email },
        "Failed to send stock digest",
      );
    }
  }

  await writeAuditLog({
    actorUserId: actor.id,
    action: "stock.digest_send",
    objectType: "stock_reports",
    objectId: "digest",
    summary: `${actor.name} sent stock digest to ${admins.length} admin(s).`,
    ip: meta?.ip,
    userAgent: meta?.userAgent,
  });

  return {
    recipients: admins.length,
    delivered,
  };
}

function startOfUtcDay(isoDate: string): Date {
  return new Date(`${isoDate}T00:00:00.000Z`);
}

function endOfUtcDay(isoDate: string): Date {
  return new Date(`${isoDate}T23:59:59.999Z`);
}

function attrString(
  attrs: Prisma.JsonValue | null | undefined,
  key: string,
): string | undefined {
  if (!attrs || typeof attrs !== "object" || Array.isArray(attrs)) return undefined;
  const value = (attrs as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

type SalesReportRow = {
  id: string;
  soldAt: string;
  type: { id: string; key: string; label: string };
  serial: string;
  unitId: string | null;
  attributes: Record<string, unknown> | null;
  brand?: string;
  model?: string;
  attributeLabel?: string | null;
  seller: {
    id: string;
    name: string;
    email: string;
    role: string;
    workingDistrict?: string;
  } | null;
  client: {
    id: string;
    fullName: string;
    phone?: string;
    simNumber?: string;
    variantKey?: string;
    entryId: string;
    gpsLat?: number;
    gpsLng?: number;
    hasGpsPhoto?: boolean;
    evidenceFiles?: Array<{
      id: string;
      originalName: string;
      contentType: string;
    }>;
  } | null;
  refType?: string;
  refId?: string;
  note?: string;
  /** stock = consumed unit; commercial_sale / legacy_evidence = pre-stock-link records */
  source: "stock" | "commercial_sale" | "legacy_evidence";
  /** Present for legacy_evidence so the sold sheet can open the proof file. */
  evidenceFileId?: string;
};

function matchesSearch(
  search: string | undefined,
  parts: Array<string | null | undefined>,
) {
  if (!search?.trim()) return true;
  const q = search.trim().toLowerCase();
  return parts.some((p) => p?.toLowerCase().includes(q));
}

/**
 * Date-range sold report (Admin/Ops).
 * Primary: StockMovement.type = sale (serial consumed from holder stock).
 * Also includes historical smartphone commercial sales and legacy COA file
 * evidence that never linked a stock serial (so already-sold phones still appear).
 */
export async function getSalesReport(actor: AuthUser, query: SalesReportQuery) {
  requireAdmin(actor);

  const from = startOfUtcDay(query.from);
  const to = endOfUtcDay(query.to);
  if (from > to) {
    throw errors.badRequest("`from` must be on or before `to`");
  }

  const includeLegacySmartphones =
    !query.typeKey || query.typeKey === "smartphone";
  const search = query.search?.trim();

  const where: Prisma.StockMovementWhereInput = {
    type: "sale",
    createdAt: { gte: from, lte: to },
  };

  if (query.holderUserId) {
    where.fromHolderId = query.holderUserId;
  }

  const unitWhere: Prisma.StockUnitWhereInput = {};
  if (query.typeKey) unitWhere.type = { key: query.typeKey };
  if (search) {
    unitWhere.OR = [
      { serial: { contains: search, mode: "insensitive" } },
      {
        attributes: {
          path: ["model"],
          string_contains: search,
        },
      },
      {
        attributes: {
          path: ["brand"],
          string_contains: search,
        },
      },
    ];
  }
  if (query.brand?.trim()) {
    unitWhere.AND = [
      ...(Array.isArray(unitWhere.AND) ? unitWhere.AND : []),
      {
        attributes: {
          path: ["brand"],
          equals: query.brand.trim(),
        },
      },
    ];
  }
  if (query.model?.trim()) {
    unitWhere.AND = [
      ...(Array.isArray(unitWhere.AND) ? unitWhere.AND : []),
      {
        attributes: {
          path: ["model"],
          equals: query.model.trim(),
        },
      },
    ];
  }
  if (Object.keys(unitWhere).length > 0) {
    where.unit = unitWhere;
  }

  const movements = await prisma.stockMovement.findMany({
    where,
    include: {
      unit: {
        include: {
          type: { select: { id: true, key: true, label: true } },
        },
      },
    },
    orderBy: { createdAt: "desc" },
    take: 10_000,
  });

  const holderIds = [
    ...new Set(
      movements
        .map((m) => m.fromHolderId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  const clientIds = [
    ...new Set(
      movements
        .filter((m) => m.refType === "coa_evidence_client" && m.refId)
        .map((m) => m.refId as string),
    ),
  ];
  const linkedSaleIds = [
    ...new Set(
      movements
        .filter((m) => m.refType === "sale" && m.refId)
        .map((m) => m.refId as string),
    ),
  ];

  const [holders, clients, linkedSales] = await Promise.all([
    holderIds.length
      ? prisma.user.findMany({
          where: { id: { in: holderIds } },
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            workingDistrict: true,
          },
        })
      : Promise.resolve([]),
    clientIds.length
      ? prisma.coaEvidenceClient.findMany({
          where: { id: { in: clientIds } },
          select: {
            id: true,
            fullName: true,
            phone: true,
            simNumber: true,
            variantKey: true,
            entryId: true,
            gpsLat: true,
            gpsLng: true,
            gpsPhotoKey: true,
            entry: {
              select: {
                files: {
                  select: {
                    id: true,
                    originalName: true,
                    contentType: true,
                  },
                  orderBy: { createdAt: "asc" },
                  take: 8,
                },
              },
            },
          },
        })
      : Promise.resolve([]),
    linkedSaleIds.length
      ? prisma.sale.findMany({
          where: { id: { in: linkedSaleIds } },
          select: {
            id: true,
            customerName: true,
            customerPhone: true,
            productName: true,
            productCategory: true,
          },
        })
      : Promise.resolve([]),
  ]);

  const holderById = new Map(holders.map((h) => [h.id, h]));
  const clientById = new Map(clients.map((c) => [c.id, c]));
  const saleById = new Map(linkedSales.map((s) => [s.id, s]));

  const rows: SalesReportRow[] = movements.map((m) => {
    const attrs =
      m.unit.attributes &&
      typeof m.unit.attributes === "object" &&
      !Array.isArray(m.unit.attributes)
        ? (m.unit.attributes as Record<string, unknown>)
        : undefined;
    const seller = m.fromHolderId ? holderById.get(m.fromHolderId) : undefined;
    const evidenceClient =
      m.refType === "coa_evidence_client" && m.refId
        ? clientById.get(m.refId)
        : undefined;
    const sale =
      m.refType === "sale" && m.refId ? saleById.get(m.refId) : undefined;

    const client = evidenceClient
      ? {
          id: evidenceClient.id,
          fullName: evidenceClient.fullName,
          phone: evidenceClient.phone ?? undefined,
          simNumber: evidenceClient.simNumber ?? undefined,
          variantKey: evidenceClient.variantKey ?? undefined,
          entryId: evidenceClient.entryId,
          gpsLat: evidenceClient.gpsLat ?? undefined,
          gpsLng: evidenceClient.gpsLng ?? undefined,
          hasGpsPhoto: Boolean(evidenceClient.gpsPhotoKey),
          evidenceFiles: evidenceClient.entry.files.map((f) => ({
            id: f.id,
            originalName: f.originalName,
            contentType: f.contentType,
          })),
        }
      : sale
        ? {
            id: sale.id,
            fullName: sale.customerName,
            phone: sale.customerPhone ?? undefined,
            simNumber: undefined,
            variantKey: undefined,
            entryId: sale.id,
          }
        : null;

    return {
      id: m.id,
      soldAt: m.createdAt.toISOString(),
      type: m.unit.type,
      serial: m.unit.serial,
      unitId: m.unit.id,
      attributes: attrs ?? null,
      brand: attrString(m.unit.attributes, "brand"),
      model: attrString(m.unit.attributes, "model"),
      attributeLabel: formatAttributeLabel(
        attrs as Record<string, unknown> | undefined,
      ),
      seller: seller
        ? {
            id: seller.id,
            name: seller.name,
            email: seller.email,
            role: seller.role,
            workingDistrict: seller.workingDistrict ?? undefined,
          }
        : null,
      client,
      refType: m.refType ?? undefined,
      refId: m.refId ?? undefined,
      note: m.note ?? undefined,
      source: "stock" as const,
    };
  });

  // Historical smartphones logged without stock consume (commercial Sale / file upload).
  if (includeLegacySmartphones) {
    const phoneType =
      (await prisma.stockItemType.findUnique({
        where: { key: "smartphone" },
        select: { id: true, key: true, label: true },
      })) ?? { id: "smartphone", key: "smartphone", label: "Smartphone" };

    const saleWhere: Prisma.SaleWhereInput = {
      productCategory: "smartphone",
      soldAt: { gte: from, lte: to },
      ...(query.holderUserId ? { tcUserId: query.holderUserId } : {}),
      ...(linkedSaleIds.length ? { id: { notIn: linkedSaleIds } } : {}),
    };
    if (search) {
      saleWhere.OR = [
        { productName: { contains: search, mode: "insensitive" } },
        { customerName: { contains: search, mode: "insensitive" } },
        { customerPhone: { contains: search, mode: "insensitive" } },
      ];
    }
    if (query.brand?.trim() || query.model?.trim()) {
      // Commercial rows only have productName — apply as contains filters.
      const bits = [query.brand?.trim(), query.model?.trim()].filter(Boolean);
      saleWhere.AND = bits.map((bit) => ({
        productName: { contains: bit!, mode: "insensitive" as const },
      }));
    }

    const orphanSales = await prisma.sale.findMany({
      where: saleWhere,
      include: {
        tcUser: {
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            workingDistrict: true,
          },
        },
      },
      orderBy: { soldAt: "desc" },
      take: 2_000,
    });

    for (const sale of orphanSales) {
      const model = sale.productName.trim() || "Smartphone";
      rows.push({
        id: `commercial-sale:${sale.id}`,
        soldAt: sale.soldAt.toISOString(),
        type: phoneType,
        serial: "—",
        unitId: null,
        attributes: { model },
        brand: undefined,
        model,
        attributeLabel: model,
        seller: {
          id: sale.tcUser.id,
          name: sale.tcUser.name,
          email: sale.tcUser.email,
          role: sale.tcUser.role,
          workingDistrict: sale.tcUser.workingDistrict ?? undefined,
        },
        client: {
          id: sale.id,
          fullName: sale.customerName,
          phone: sale.customerPhone ?? undefined,
          entryId: sale.id,
        },
        refType: "sale",
        refId: sale.id,
        note: "Commercial sale recorded before stock serial linking",
        source: "commercial_sale",
      });
    }

    const metric = await prisma.coaMetric.findUnique({
      where: { key: "smartphone_installments" },
      select: { id: true },
    });
    if (metric) {
      const legacyEntries = await prisma.coaPerformanceEntry.findMany({
        where: {
          metricId: metric.id,
          createdAt: { gte: from, lte: to },
          ...(query.holderUserId ? { coaUserId: query.holderUserId } : {}),
          files: { some: {} },
          clientRows: { none: {} },
        },
        include: {
          coa: {
            select: {
              id: true,
              name: true,
              email: true,
              role: true,
              workingDistrict: true,
            },
          },
          files: {
            select: { id: true, originalName: true, createdAt: true },
            orderBy: { createdAt: "asc" },
            take: 1,
          },
        },
        orderBy: { createdAt: "desc" },
        take: 2_000,
      });

      for (const entry of legacyEntries) {
        const soldAt = entry.files[0]?.createdAt ?? entry.createdAt;
        if (soldAt < from || soldAt > to) continue;
        if (
          !matchesSearch(search, [
            entry.coa.name,
            entry.files[0]?.originalName,
            "smartphone",
          ])
        ) {
          continue;
        }
        if (query.brand?.trim() || query.model?.trim()) {
          // No structured brand/model on legacy file rows.
          continue;
        }

        rows.push({
          id: `legacy-evidence:${entry.id}`,
          soldAt: soldAt.toISOString(),
          type: phoneType,
          serial: "—",
          unitId: null,
          attributes: null,
          attributeLabel: "Legacy file evidence",
          seller: {
            id: entry.coa.id,
            name: entry.coa.name,
            email: entry.coa.email,
            role: entry.coa.role,
            workingDistrict: entry.coa.workingDistrict ?? undefined,
          },
          client: null,
          refType: "coa_performance_entry",
          refId: entry.id,
          note: entry.files[0]?.originalName
            ? `Legacy upload: ${entry.files[0].originalName} (serial was not linked to stock)`
            : "Legacy smartphone evidence without stock serial",
          source: "legacy_evidence",
          evidenceFileId: entry.files[0]?.id,
        });
      }
    }
  }

  rows.sort(
    (a, b) => new Date(b.soldAt).getTime() - new Date(a.soldAt).getTime(),
  );

  const total = rows.length;
  const skip = (query.page - 1) * query.pageSize;
  const pageRows = rows.slice(skip, skip + query.pageSize);

  const byTypeKey = new Map<
    string,
    { typeKey: string; typeLabel: string; count: number }
  >();
  const bySmartphoneModel = new Map<string, number>();
  const bySource = {
    stock: 0,
    commercial_sale: 0,
    legacy_evidence: 0,
  };

  for (const row of rows) {
    bySource[row.source] += 1;
    const key = row.type.key;
    const existing = byTypeKey.get(key);
    if (existing) existing.count += 1;
    else {
      byTypeKey.set(key, {
        typeKey: key,
        typeLabel: row.type.label,
        count: 1,
      });
    }
    if (key === "smartphone") {
      const model =
        row.model ??
        row.brand ??
        (row.source === "legacy_evidence" ? "Legacy (no serial)" : "Unknown");
      bySmartphoneModel.set(model, (bySmartphoneModel.get(model) ?? 0) + 1);
    }
  }

  return {
    from: query.from,
    to: query.to,
    page: query.page,
    pageSize: query.pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
    summary: {
      total,
      bySource,
      /** Non-serialized / legacy rows (commercial + file evidence). */
      nonSerialized: bySource.commercial_sale + bySource.legacy_evidence,
      byType: [...byTypeKey.values()].sort((a, b) =>
        a.typeLabel.localeCompare(b.typeLabel),
      ),
      bySmartphoneModel: [...bySmartphoneModel.entries()]
        .map(([model, count]) => ({ model, count }))
        .sort((a, b) => b.count - a.count || a.model.localeCompare(b.model)),
    },
    data: pageRows,
  };
}

export async function exportSalesReportCsv(
  actor: AuthUser,
  query: Omit<SalesReportQuery, "page" | "pageSize">,
) {
  const report = await getSalesReport(actor, {
    ...query,
    page: 1,
    pageSize: 10_000,
  });

  const header = [
    "soldAt",
    "source",
    "typeKey",
    "typeLabel",
    "serial",
    "brand",
    "model",
    "sellerName",
    "sellerEmail",
    "sellerRole",
    "clientName",
    "clientPhone",
    "clientSim",
    "refType",
    "refId",
    "note",
  ];

  const lines = [header.join(",")];
  for (const row of report.data) {
    const cells = [
      row.soldAt,
      row.source,
      row.type.key,
      row.type.label,
      row.serial,
      row.brand ?? "",
      row.model ?? "",
      row.seller?.name ?? "",
      row.seller?.email ?? "",
      row.seller?.role ?? "",
      row.client?.fullName ?? "",
      row.client?.phone ?? "",
      row.client?.simNumber ?? "",
      row.refType ?? "",
      row.refId ?? "",
      row.note ?? "",
    ].map((cell) => {
      const s = String(cell);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    });
    lines.push(cells.join(","));
  }

  return {
    filename: `stock-sales-${query.from}_to_${query.to}.csv`,
    csv: lines.join("\n"),
  };
}
