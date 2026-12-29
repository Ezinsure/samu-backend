import { Prisma, type StockUnitStatus } from "@prisma/client";
import { writeAuditLog } from "../../lib/audit.js";
import { errors } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import type { AuthUser } from "../../types/express.js";
import {
  normalizeUnitAttributes,
  parseAttributesSchema,
  type StockAttributesSchema,
} from "./stock-attributes.js";
import {
  creditBalance,
  isQuantityTracked,
} from "./stock-balance.service.js";
import {
  LEGACY_ROUTER_TYPE_KEYS,
  STOCK_ITEM_TYPE_CATALOG,
} from "./stock-types.catalog.js";
import type {
  AddAttributeOptionInput,
  CreateStockTypeInput,
  IntakeUnitsInput,
  ListUnitsQuery,
  PreviewIntakeInput,
  UpdateStockTypeInput,
  UpdateStockUnitInput,
} from "./stock.schemas.js";
import { findUnitsOnOpenReturn } from "./stock-returns.service.js";
import { normalizeSerial } from "./stock-serial.js";
import { METADATA_EDITABLE_STATUSES } from "./stock-status.js";

type RequestMeta = { ip?: string; userAgent?: string };

const HOLDER_ROLES = [
  "TERRITORY_COORDINATOR",
  "COMMUNITY_OPPORTUNITY_ASSOCIATE",
] as const;

function requireAdmin(actor: AuthUser) {
  if (actor.role !== "ADMIN" && actor.role !== "OPERATIONS_MANAGER") {
    throw errors.forbidden("Only Admin or Operations Manager can manage inventory");
  }
}

function isHolder(actor: AuthUser) {
  return (HOLDER_ROLES as readonly string[]).includes(actor.role);
}

function requireStockAccess(actor: AuthUser) {
  if (
    actor.role !== "ADMIN" &&
    actor.role !== "OPERATIONS_MANAGER" &&
    !isHolder(actor)
  ) {
    throw errors.forbidden(
      "Stock access is limited to Admin, Operations Manager, TC, and COA",
    );
  }
}

function isInventoryAdmin(actor: AuthUser) {
  return actor.role === "ADMIN" || actor.role === "OPERATIONS_MANAGER";
}

const INTAKE_INSERT_CHUNK = 250;
/** Large intakes (hundreds of serials) need more than the default 5s interactive tx. */
const INTAKE_TX_TIMEOUT_MS = 120_000;

function chunkArray<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

function mergeAttributesSchema(
  existingRaw: Prisma.JsonValue | null | undefined,
  seed: StockAttributesSchema | undefined,
): Prisma.InputJsonValue | typeof Prisma.DbNull | undefined {
  if (!seed) return existingRaw == null ? Prisma.DbNull : undefined;
  const seedFields = seed.fields ?? [];
  const existingFields = parseAttributesSchema(existingRaw);
  if (existingFields.length === 0) {
    return seed as unknown as Prisma.InputJsonValue;
  }

  const byKey = new Map(existingFields.map((f) => [f.key, f]));
  for (const seedField of seedFields) {
    const current = byKey.get(seedField.key);
    if (!current) {
      byKey.set(seedField.key, seedField);
      continue;
    }
    // Keep catalog order for seeded options, then admin-added extras, with Other last.
    if (seedField.type === "select" || current.type === "select") {
      const existingByValue = new Map(
        (current.options ?? []).map((opt) => [opt.value, opt]),
      );
      const seedValues = new Set(
        (seedField.options ?? []).map((opt) => opt.value),
      );
      const ordered: Array<{ value: string; label: string }> = [];
      for (const opt of seedField.options ?? []) {
        ordered.push(existingByValue.get(opt.value) ?? opt);
      }
      for (const opt of current.options ?? []) {
        if (!seedValues.has(opt.value)) ordered.push(opt);
      }
      const other = ordered.filter((opt) => opt.value === "Other");
      const rest = ordered.filter((opt) => opt.value !== "Other");
      byKey.set(seedField.key, {
        ...current,
        type: "select",
        label: current.label || seedField.label,
        required: current.required ?? seedField.required,
        placeholder: current.placeholder ?? seedField.placeholder,
        options: [...rest, ...other],
      });
      continue;
    }
    byKey.set(seedField.key, {
      ...current,
      label: current.label || seedField.label,
      required: current.required ?? seedField.required,
      placeholder: current.placeholder ?? seedField.placeholder,
    });
  }

  // Preserve field order: seed keys first, then any extra admin fields.
  const ordered: typeof existingFields = [];
  const seen = new Set<string>();
  for (const seedField of seedFields) {
    const merged = byKey.get(seedField.key);
    if (merged) {
      ordered.push(merged);
      seen.add(seedField.key);
    }
  }
  for (const field of existingFields) {
    if (!seen.has(field.key)) ordered.push(field);
  }

  return { fields: ordered } as unknown as Prisma.InputJsonValue;
}

export async function ensureStockItemTypes(): Promise<number> {
  let upserted = 0;
  for (const seed of STOCK_ITEM_TYPE_CATALOG) {
    const trackingMode = seed.trackingMode ?? "serialized";
    const existing = await prisma.stockItemType.findUnique({
      where: { key: seed.key },
      select: { attributesSchema: true },
    });
    const attributesSchema = mergeAttributesSchema(
      existing?.attributesSchema,
      seed.attributesSchema,
    );

    await prisma.stockItemType.upsert({
      where: { key: seed.key },
      create: {
        key: seed.key,
        label: seed.label,
        description: seed.description,
        enabled: seed.enabled,
        sortOrder: seed.sortOrder,
        trackingMode,
        ...(seed.attributesSchema
          ? {
              attributesSchema:
                seed.attributesSchema as unknown as Prisma.InputJsonValue,
            }
          : {}),
      },
      update: {
        label: seed.label,
        description: seed.description,
        enabled: seed.enabled,
        sortOrder: seed.sortOrder,
        trackingMode,
        ...(attributesSchema !== undefined
          ? { attributesSchema }
          : {}),
      },
    });
    upserted += 1;
  }

  // Keep legacy HBB/OBB type rows for history, but hide them from intake/assign.
  await prisma.stockItemType.updateMany({
    where: { key: { in: [...LEGACY_ROUTER_TYPE_KEYS] } },
    data: { enabled: false },
  });

  return upserted;
}

function toPublicType(row: {
  id: string;
  key: string;
  label: string;
  description: string | null;
  enabled: boolean;
  sortOrder: number;
  trackingMode?: "serialized" | "quantity";
  lowStockThreshold?: number;
  attributesSchema?: Prisma.JsonValue | null;
  updatedAt: Date;
  _count?: { units: number };
}) {
  const fields = parseAttributesSchema(row.attributesSchema);
  return {
    id: row.id,
    key: row.key,
    label: row.label,
    description: row.description ?? undefined,
    enabled: row.enabled,
    sortOrder: row.sortOrder,
    trackingMode: row.trackingMode ?? "serialized",
    lowStockThreshold: row.lowStockThreshold ?? 10,
    attributesSchema: fields.length ? { fields } : undefined,
    unitCount: row._count?.units ?? 0,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toPublicUnit(row: {
  id: string;
  serial: string;
  status: StockUnitStatus;
  condition: string | null;
  notes: string | null;
  attributes: Prisma.JsonValue | null;
  createdAt: Date;
  updatedAt: Date;
  type: { id: string; key: string; label: string };
  holder: { id: string; name: string; email: string; role: string } | null;
  intakeBatch?: {
    id: string;
    label: string;
    receivedAt: Date;
  } | null;
}) {
  return {
    id: row.id,
    serial: row.serial,
    status: row.status,
    condition: row.condition ?? undefined,
    notes: row.notes ?? undefined,
    attributes:
      row.attributes && typeof row.attributes === "object" && !Array.isArray(row.attributes)
        ? (row.attributes as Record<string, unknown>)
        : undefined,
    type: row.type,
    holder: row.holder
      ? {
          id: row.holder.id,
          name: row.holder.name,
          email: row.holder.email,
          role: row.holder.role,
        }
      : null,
    intakeBatch: row.intakeBatch
      ? {
          id: row.intakeBatch.id,
          label: row.intakeBatch.label,
          receivedAt: row.intakeBatch.receivedAt.toISOString(),
        }
      : undefined,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listTypes(actor: AuthUser, opts?: { includeDisabled?: boolean }) {
  requireStockAccess(actor);
  if (opts?.includeDisabled && !isInventoryAdmin(actor)) {
    throw errors.forbidden("Only Admin or Operations Manager can list disabled types");
  }
  await ensureStockItemTypes();
  const rows = await prisma.stockItemType.findMany({
    where: opts?.includeDisabled ? undefined : { enabled: true },
    include: { _count: { select: { units: true } } },
    orderBy: [{ sortOrder: "asc" }, { label: "asc" }],
  });

  // For quantity-tracked types, unitCount is the live pool (balances), not
  // legacy serialized StockUnit rows.
  const quantityRows = rows.filter((r) => r.trackingMode === "quantity");
  if (quantityRows.length === 0) return rows.map(toPublicType);

  const balances = await prisma.stockBalance.findMany({
    where: { typeId: { in: quantityRows.map((r) => r.id) } },
    select: {
      typeId: true,
      holderUserId: true,
      quantity: true,
      reservedQuantity: true,
    },
  });
  const poolByType = new Map<string, number>();
  for (const bal of balances) {
    const onHand =
      bal.holderUserId == null
        ? Math.max(0, bal.quantity) // include reserved (pending assign) in type pool
        : Math.max(0, bal.quantity);
    poolByType.set(bal.typeId, (poolByType.get(bal.typeId) ?? 0) + onHand);
  }

  return rows.map((row) => {
    const base = toPublicType(row);
    if (row.trackingMode !== "quantity") return base;
    return { ...base, unitCount: poolByType.get(row.id) ?? 0 };
  });
}

export async function createType(
  input: CreateStockTypeInput,
  actor: AuthUser,
  meta?: RequestMeta,
) {
  requireAdmin(actor);
  const existing = await prisma.stockItemType.findUnique({
    where: { key: input.key },
  });
  if (existing) throw errors.conflict("A device type with this key already exists");

  const row = await prisma.stockItemType.create({
    data: {
      key: input.key,
      label: input.label,
      description: input.description ?? null,
      enabled: input.enabled ?? true,
      sortOrder: input.sortOrder ?? 100,
    },
    include: { _count: { select: { units: true } } },
  });

  await writeAuditLog({
    actorUserId: actor.id,
    action: "stock.type_create",
    objectType: "stock_item_type",
    objectId: row.id,
    summary: `${actor.name} created stock type ${row.key}.`,
    ip: meta?.ip,
    userAgent: meta?.userAgent,
  });

  return toPublicType(row);
}

export async function updateType(
  key: string,
  input: UpdateStockTypeInput,
  actor: AuthUser,
  meta?: RequestMeta,
) {
  requireAdmin(actor);
  const existing = await prisma.stockItemType.findUnique({ where: { key } });
  if (!existing) throw errors.notFound("Device type not found");

  const row = await prisma.stockItemType.update({
    where: { key },
    data: {
      label: input.label,
      description: input.description === undefined ? undefined : input.description,
      enabled: input.enabled,
      sortOrder: input.sortOrder,
      lowStockThreshold: input.lowStockThreshold,
    },
    include: { _count: { select: { units: true } } },
  });

  await writeAuditLog({
    actorUserId: actor.id,
    action: "stock.type_update",
    objectType: "stock_item_type",
    objectId: row.id,
    summary: `${actor.name} updated stock type ${row.key}.`,
    ip: meta?.ip,
    userAgent: meta?.userAgent,
  });

  return toPublicType(row);
}

/**
 * Persist a new select option on a stock type attribute field (e.g. model).
 * Idempotent: existing values are left unchanged. "Other" stays last.
 */
export async function addAttributeOption(
  typeKey: string,
  input: AddAttributeOptionInput,
  actor: AuthUser,
  meta?: RequestMeta,
) {
  requireAdmin(actor);

  const type = await prisma.stockItemType.findUnique({ where: { key: typeKey } });
  if (!type) throw errors.notFound("Device type not found");

  const fields = parseAttributesSchema(type.attributesSchema);
  const field = fields.find((f) => f.key === input.fieldKey);
  if (!field) {
    throw errors.badRequest(
      `Attribute field "${input.fieldKey}" is not defined on ${type.label}`,
    );
  }
  if (field.type !== "select") {
    throw errors.badRequest(
      `Attribute field "${field.label}" is not a selectable list`,
    );
  }

  const value = input.value.trim();
  const label = (input.label ?? value).trim();
  const options = [...(field.options ?? [])];
  const existingIdx = options.findIndex(
    (o) => o.value.toLowerCase() === value.toLowerCase(),
  );
  if (existingIdx >= 0) {
    const row = await prisma.stockItemType.findUniqueOrThrow({
      where: { id: type.id },
      include: { _count: { select: { units: true } } },
    });
    return {
      type: toPublicType(row),
      option: options[existingIdx]!,
      created: false,
    };
  }

  const otherIdx = options.findIndex(
    (o) => o.value.toLowerCase() === "other",
  );
  const nextOption = { value, label };
  if (otherIdx >= 0) {
    options.splice(otherIdx, 0, nextOption);
  } else {
    options.push(nextOption);
  }

  const nextFields = fields.map((f) =>
    f.key === field.key ? { ...f, type: "select" as const, options } : f,
  );
  const attributesSchema = {
    fields: nextFields,
  } as unknown as Prisma.InputJsonValue;

  const row = await prisma.stockItemType.update({
    where: { id: type.id },
    data: { attributesSchema },
    include: { _count: { select: { units: true } } },
  });

  await writeAuditLog({
    actorUserId: actor.id,
    action: "stock.attribute_option_add",
    objectType: "stock_item_type",
    objectId: row.id,
    summary: `${actor.name} added ${field.key} option "${value}" on ${row.key}.`,
    ip: meta?.ip,
    userAgent: meta?.userAgent,
  });

  return {
    type: toPublicType(row),
    option: nextOption,
    created: true,
  };
}

/** Promote custom select values from intake onto the type catalog. */
async function promoteCustomAttributeOptions(
  prepared: Array<{
    type: { id: string; key: string; attributesSchema: Prisma.JsonValue | null };
    attributes: Record<string, string> | null;
  }>,
  actor: AuthUser,
  meta?: RequestMeta,
) {
  const seen = new Set<string>();
  for (const { type, attributes } of prepared) {
    if (!attributes) continue;
    const fields = parseAttributesSchema(type.attributesSchema);
    for (const field of fields) {
      if (field.type !== "select" || !field.options?.length) continue;
      const value = attributes[field.key]?.trim();
      if (!value) continue;
      const allowed = new Set(field.options.map((o) => o.value));
      if (!allowed.has("Other")) continue;
      if (allowed.has(value) || value.toLowerCase() === "other") continue;
      const dedupeKey = `${type.key}:${field.key}:${value.toLowerCase()}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      try {
        await addAttributeOption(
          type.key,
          { fieldKey: field.key, value },
          actor,
          meta,
        );
      } catch {
        // Non-fatal: intake already succeeded; catalog extend is best-effort.
      }
    }
  }
}

export async function getOverview(actor: AuthUser) {
  requireAdmin(actor);
  await ensureStockItemTypes();

  const types = await prisma.stockItemType.findMany({
    where: { enabled: true },
    orderBy: [{ sortOrder: "asc" }, { label: "asc" }],
  });
  const quantityTypeIds = new Set(
    types.filter((t) => t.trackingMode === "quantity").map((t) => t.id),
  );

  // Serialized devices: count StockUnit rows.
  // Quantity-tracked types (e.g. SIMs): ignore legacy serial pool rows for
  // on-hand statuses — balances are the source of truth. Keep sold/faulty
  // units created when a serial is bound at sale/activation.
  const serializedGrouped = await prisma.stockUnit.groupBy({
    by: ["status"],
    where: { typeId: { notIn: [...quantityTypeIds] } },
    _count: { _all: true },
  });
  const quantityTerminalGrouped =
    quantityTypeIds.size > 0
      ? await prisma.stockUnit.groupBy({
          by: ["status"],
          where: {
            typeId: { in: [...quantityTypeIds] },
            status: {
              in: [
                "sold",
                "replaced_out",
                "returned_by_customer",
                "damaged",
                "returned_to_supplier",
                "written_off",
              ],
            },
          },
          _count: { _all: true },
        })
      : [];

  const byStatus: Record<string, number> = {};
  for (const row of [...serializedGrouped, ...quantityTerminalGrouped]) {
    byStatus[row.status] = (byStatus[row.status] ?? 0) + row._count._all;
  }

  const byTypeRows = await prisma.stockUnit.groupBy({
    by: ["typeId", "status"],
    _count: { _all: true },
  });

  const balances = await prisma.stockBalance.findMany({
    where: { type: { trackingMode: "quantity", enabled: true } },
    include: { type: { select: { id: true, key: true, label: true } } },
  });

  const qtyByTypeId = new Map<
    string,
    { warehouse: number; withHolder: number; inTransit: number }
  >();
  for (const bal of balances) {
    const bucket = qtyByTypeId.get(bal.typeId) ?? {
      warehouse: 0,
      withHolder: 0,
      inTransit: 0,
    };
    if (bal.holderUserId == null) {
      bucket.warehouse += Math.max(0, bal.quantity - bal.reservedQuantity);
      bucket.inTransit += Math.max(0, bal.reservedQuantity);
    } else {
      bucket.withHolder += Math.max(0, bal.quantity);
    }
    qtyByTypeId.set(bal.typeId, bucket);
  }

  let qtyWarehouse = 0;
  let qtyWithHolder = 0;
  let qtyInTransit = 0;
  for (const q of qtyByTypeId.values()) {
    qtyWarehouse += q.warehouse;
    qtyWithHolder += q.withHolder;
    qtyInTransit += q.inTransit;
  }

  const byType = types.map((t) => {
    const counts: Record<string, number> = {};
    let serializedTotal = 0;
    for (const row of byTypeRows) {
      if (row.typeId !== t.id) continue;
      counts[row.status] = row._count._all;
      serializedTotal += row._count._all;
    }

    if (t.trackingMode === "quantity") {
      const q = qtyByTypeId.get(t.id) ?? {
        warehouse: 0,
        withHolder: 0,
        inTransit: 0,
      };
      const sold = counts.sold ?? 0;
      const returned = counts.returned_by_customer ?? 0;
      const damaged = counts.damaged ?? 0;
      const toSupplier = counts.returned_to_supplier ?? 0;
      const writtenOff = counts.written_off ?? 0;
      return {
        type: {
          id: t.id,
          key: t.key,
          label: t.label,
          trackingMode: t.trackingMode,
        },
        total: q.warehouse + q.withHolder + q.inTransit + sold,
        byStatus: {
          in_warehouse: q.warehouse,
          in_transit: q.inTransit,
          with_holder: q.withHolder,
          sold,
          replaced_out: counts.replaced_out ?? 0,
          returned_by_customer: returned,
          damaged,
          returned_to_supplier: toSupplier,
          written_off: writtenOff,
        },
        quantityBalance: {
          warehouse: q.warehouse,
          withHolder: q.withHolder,
          inTransit: q.inTransit,
        },
      };
    }

    return {
      type: {
        id: t.id,
        key: t.key,
        label: t.label,
        trackingMode: t.trackingMode,
      },
      total: serializedTotal,
      byStatus: counts,
    };
  });

  const total =
    (byStatus.in_warehouse ?? 0) +
    (byStatus.in_transit ?? 0) +
    (byStatus.with_holder ?? 0) +
    (byStatus.sold ?? 0) +
    (byStatus.replaced_out ?? 0) +
    (byStatus.returned_by_customer ?? 0) +
    (byStatus.damaged ?? 0) +
    (byStatus.returned_to_supplier ?? 0) +
    (byStatus.written_off ?? 0) +
    qtyWarehouse +
    qtyWithHolder +
    qtyInTransit;

  // Month-to-date sold: serial movements + commercial/legacy (aligned with /inventory/sold).
  const now = new Date();
  const monthStart = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0),
  );
  const linkedSaleIds = (
    await prisma.stockMovement.findMany({
      where: {
        type: "sale",
        createdAt: { gte: monthStart },
        refType: "sale",
        refId: { not: null },
      },
      select: { refId: true },
    })
  )
    .map((m) => m.refId)
    .filter((id): id is string => Boolean(id));

  const smartphoneMetric = await prisma.coaMetric.findUnique({
    where: { key: "smartphone_installments" },
    select: { id: true },
  });

  const [serialSoldMtd, commercialSoldMtd, legacyEvidenceMtd] =
    await Promise.all([
      prisma.stockMovement.count({
        where: {
          createdAt: { gte: monthStart },
          OR: [
            { type: "sale" },
            // Outbound replacement only (inbound return also logs replacement).
            { type: "replacement", fromHolderId: { not: null } },
          ],
        },
      }),
      prisma.sale.count({
        where: {
          productCategory: "smartphone",
          soldAt: { gte: monthStart },
          ...(linkedSaleIds.length ? { id: { notIn: linkedSaleIds } } : {}),
        },
      }),
      smartphoneMetric
        ? prisma.coaPerformanceEntry.count({
            where: {
              metricId: smartphoneMetric.id,
              createdAt: { gte: monthStart },
              files: { some: {} },
              clientRows: { none: {} },
            },
          })
        : Promise.resolve(0),
    ]);

  return {
    total,
    byStatus: {
      in_warehouse: (byStatus.in_warehouse ?? 0) + qtyWarehouse,
      in_transit: (byStatus.in_transit ?? 0) + qtyInTransit,
      with_holder: (byStatus.with_holder ?? 0) + qtyWithHolder,
      sold: byStatus.sold ?? 0,
      replaced_out: byStatus.replaced_out ?? 0,
      returned_by_customer: byStatus.returned_by_customer ?? 0,
      damaged: byStatus.damaged ?? 0,
      returned_to_supplier: byStatus.returned_to_supplier ?? 0,
      written_off: byStatus.written_off ?? 0,
    },
    byType,
    soldThisMonth: {
      serial: serialSoldMtd,
      commercial: commercialSoldMtd,
      legacyEvidence: legacyEvidenceMtd,
      nonSerialized: commercialSoldMtd + legacyEvidenceMtd,
      total: serialSoldMtd + commercialSoldMtd + legacyEvidenceMtd,
    },
  };
}

type IntakeLine = {
  typeKey: string;
  serials?: string[];
  quantity?: number;
  condition?: string;
  attributes?: Record<string, string>;
};

function resolveIntakeLines(input: {
  typeKey?: string;
  serials?: string[];
  quantity?: number;
  condition?: string;
  attributes?: Record<string, string>;
  lines?: IntakeLine[];
}): IntakeLine[] {
  if (input.lines?.length) return input.lines;
  return [
    {
      typeKey: input.typeKey!,
      serials: input.serials,
      quantity: input.quantity,
      condition: input.condition,
      attributes: input.attributes,
    },
  ];
}

export async function previewIntake(input: PreviewIntakeInput, actor: AuthUser) {
  requireAdmin(actor);
  const lines = resolveIntakeLines(input);
  const typeKeys = [...new Set(lines.map((l) => l.typeKey))];
  const types = await prisma.stockItemType.findMany({
    where: { key: { in: typeKeys } },
  });
  const typeByKey = new Map(types.map((t) => [t.key, t]));
  for (const key of typeKeys) {
    const type = typeByKey.get(key);
    if (!type || !type.enabled) {
      throw errors.badRequest(`Device type is unavailable: ${key}`);
    }
  }

  for (const line of lines) {
    const type = typeByKey.get(line.typeKey)!;
    if (isQuantityTracked(type)) {
      if (!line.quantity || line.quantity < 1) {
        throw errors.badRequest(
          `${type.label} intake requires a quantity (serials are captured at sale)`,
        );
      }
      if (line.serials?.length) {
        throw errors.badRequest(
          `${type.label} is quantity-tracked — omit serials and provide quantity`,
        );
      }
    } else if (!line.serials?.length) {
      throw errors.badRequest(`${type.label} intake requires serial numbers`);
    }
  }

  const seenGlobal = new Set<string>();
  const rows: Array<{
    serial: string;
    typeKey: string;
    status: "ready" | "invalid" | "duplicate_in_file" | "exists";
    reason?: string;
  }> = [];
  let quantityReady = 0;

  for (const line of lines) {
    const type = typeByKey.get(line.typeKey)!;
    if (isQuantityTracked(type)) {
      quantityReady += line.quantity ?? 0;
      continue;
    }
    for (const raw of line.serials ?? []) {
      const serial = normalizeSerial(raw);
      const dedupeKey = `${type.id}:${serial}`;
      if (serial.length < 3) {
        rows.push({
          serial: raw.trim() || "(empty)",
          typeKey: line.typeKey,
          status: "invalid",
          reason: "Serial is too short",
        });
        continue;
      }
      if (seenGlobal.has(dedupeKey)) {
        rows.push({
          serial,
          typeKey: line.typeKey,
          status: "duplicate_in_file",
          reason: "Duplicate serial in this intake",
        });
        continue;
      }
      seenGlobal.add(dedupeKey);
      rows.push({ serial, typeKey: line.typeKey, status: "ready" });
    }
  }

  for (const type of types) {
    if (isQuantityTracked(type)) continue;
    const readySerials = rows
      .filter((r) => r.status === "ready" && r.typeKey === type.key)
      .map((r) => r.serial);
    if (readySerials.length === 0) continue;
    const existing = await prisma.stockUnit.findMany({
      where: { typeId: type.id, serial: { in: readySerials } },
      select: { serial: true },
    });
    const existingSet = new Set(existing.map((e) => e.serial));
    for (const row of rows) {
      if (
        row.status === "ready" &&
        row.typeKey === type.key &&
        existingSet.has(row.serial)
      ) {
        row.status = "exists";
        row.reason = "Already in stock for this device type";
      }
    }
  }

  const serialReady = rows.filter((r) => r.status === "ready").length;
  const primary = types[0];
  return {
    type: primary
      ? { id: primary.id, key: primary.key, label: primary.label }
      : { id: "", key: "", label: "" },
    total: rows.length + quantityReady,
    ready: serialReady + quantityReady,
    quantityReady,
    invalid: rows.filter((r) => r.status === "invalid").length,
    duplicates: rows.filter((r) => r.status === "duplicate_in_file").length,
    exists: rows.filter((r) => r.status === "exists").length,
    rows,
  };
}

export async function intakeUnits(
  input: IntakeUnitsInput,
  actor: AuthUser,
  meta?: RequestMeta,
) {
  requireAdmin(actor);
  const lines = resolveIntakeLines(input);
  const typeKeys = [...new Set(lines.map((l) => l.typeKey))];
  const types = await prisma.stockItemType.findMany({
    where: { key: { in: typeKeys } },
  });
  const typeByKey = new Map(types.map((t) => [t.key, t]));
  for (const key of typeKeys) {
    const type = typeByKey.get(key);
    if (!type || !type.enabled) {
      throw errors.badRequest(`Device type is unavailable: ${key}`);
    }
  }

  const prepared = lines.map((line, index) => {
    const type = typeByKey.get(line.typeKey)!;
    const attributes = isQuantityTracked(type)
      ? null
      : normalizeUnitAttributes(
          type.attributesSchema,
          line.attributes,
          `Line ${index + 1}`,
        );
    return { line, type, attributes };
  });

  const preview = await previewIntake(
    {
      lines: lines.map((l) => ({
        typeKey: l.typeKey,
        serials: l.serials,
        quantity: l.quantity,
      })),
    },
    actor,
  );
  const readyKeys = new Set(
    preview.rows
      .filter((r) => r.status === "ready")
      .map((r) => `${r.typeKey}:${r.serial}`),
  );
  const quantityTotal = prepared
    .filter(({ type }) => isQuantityTracked(type))
    .reduce((sum, { line }) => sum + (line.quantity ?? 0), 0);
  if (readyKeys.size === 0 && quantityTotal === 0) {
    throw errors.badRequest("Nothing to intake");
  }

  const receivedAt = input.receivedAt
    ? new Date(`${input.receivedAt}T12:00:00.000Z`)
    : new Date();
  if (Number.isNaN(receivedAt.getTime())) {
    throw errors.badRequest("receivedAt is invalid");
  }

  const monthLabel = receivedAt.toLocaleString("en-GB", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
  const primaryLabel =
    types.length === 1 ? types[0]!.label : "Mixed devices";
  const label = input.label?.trim() || `${primaryLabel} · ${monthLabel}`;
  const primaryTypeId = types.length === 1 ? types[0]!.id : null;

  const unitPayloads: Prisma.StockUnitCreateManyInput[] = [];
  for (const { line, type, attributes } of prepared) {
    if (isQuantityTracked(type)) continue;
    const condition =
      line.condition?.trim() || input.condition?.trim() || null;
    for (const raw of line.serials ?? []) {
      const serial = normalizeSerial(raw);
      if (!readyKeys.has(`${type.key}:${serial}`)) continue;
      unitPayloads.push({
        typeId: type.id,
        serial,
        status: "in_warehouse",
        condition,
        notes: input.notes?.trim() || null,
        attributes: attributes
          ? (attributes as Prisma.InputJsonValue)
          : undefined,
      });
    }
  }

  let batchId = "";
  let createdCount = 0;
  await prisma.$transaction(
    async (tx) => {
      const batch = await tx.stockIntakeBatch.create({
        data: {
          label,
          supplierRef: input.supplierRef?.trim() || null,
          note: input.notes?.trim() || null,
          typeId: primaryTypeId,
          createdByUserId: actor.id,
          receivedAt,
        },
      });
      batchId = batch.id;

      for (const { line, type } of prepared) {
        if (!isQuantityTracked(type)) continue;
        const qty = line.quantity ?? 0;
        if (qty < 1) continue;
        await tx.stockIntakeBatchLine.create({
          data: {
            batchId: batch.id,
            typeId: type.id,
            quantity: qty,
            condition:
              line.condition?.trim() || input.condition?.trim() || null,
          },
        });
        await creditBalance(tx, {
          typeId: type.id,
          holderUserId: null,
          quantity: qty,
          kind: "intake",
          actorUserId: actor.id,
          toHolderId: null,
          reasonCode: "warehouse_intake",
          note: input.notes?.trim() || null,
          refType: "stock_intake_batch",
          refId: batch.id,
        });
        createdCount += qty;
      }

      if (unitPayloads.length > 0) {
        const withBatch = unitPayloads.map((row) => ({
          ...row,
          intakeBatchId: batch.id,
        }));

        const createdIds: string[] = [];
        for (const chunk of chunkArray(withBatch, INTAKE_INSERT_CHUNK)) {
          const created = await tx.stockUnit.createManyAndReturn({
            data: chunk,
            select: { id: true },
          });
          for (const row of created) createdIds.push(row.id);
        }
        createdCount += createdIds.length;

        const note = input.notes?.trim() || null;
        for (const chunk of chunkArray(createdIds, INTAKE_INSERT_CHUNK)) {
          await tx.stockMovement.createMany({
            data: chunk.map((unitId) => ({
              unitId,
              type: "intake" as const,
              actorUserId: actor.id,
              note,
              reasonCode: "warehouse_intake",
              refType: "stock_intake_batch",
              refId: batch.id,
            })),
          });
        }

        // Aggregate serialized intake as batch lines for composition reports.
        const byType = new Map<string, number>();
        for (const row of unitPayloads) {
          byType.set(row.typeId, (byType.get(row.typeId) ?? 0) + 1);
        }
        for (const [typeId, quantity] of byType) {
          await tx.stockIntakeBatchLine.create({
            data: { batchId: batch.id, typeId, quantity },
          });
        }
      }
    },
    { timeout: INTAKE_TX_TIMEOUT_MS, maxWait: 20_000 },
  );

  await writeAuditLog({
    actorUserId: actor.id,
    action: "stock.intake",
    objectType: "stock_intake_batch",
    objectId: batchId,
    summary: `${actor.name} intaked ${createdCount} unit(s) into batch "${label}".`,
    ip: meta?.ip,
    userAgent: meta?.userAgent,
  });

  // Persist custom brand/model (etc.) values so they appear in selects next time.
  if (createdCount > 0) {
    await promoteCustomAttributeOptions(prepared, actor, meta);
  }

  return {
    created: createdCount,
    skipped: Math.max(0, preview.total - createdCount),
    batchId,
    batchLabel: label,
    preview,
  };
}

function mineStockWhere(actor: AuthUser): Prisma.StockUnitWhereInput {
  if (actor.role === "ADMIN" || actor.role === "OPERATIONS_MANAGER") {
    // Unassigned warehouse stock OR held by this HO staff — not other TCs/COAs.
    return {
      OR: [{ holderUserId: null }, { holderUserId: actor.id }],
    };
  }
  return { holderUserId: actor.id };
}

export async function listUnits(query: ListUnitsQuery, actor: AuthUser) {
  requireStockAccess(actor);

  const where: Prisma.StockUnitWhereInput = {};
  if (query.status) where.status = query.status;
  if (query.typeKey) where.type = { key: query.typeKey };
  if (query.search) {
    where.AND = [
      ...(Array.isArray(where.AND) ? where.AND : []),
      {
        OR: [
          { serial: { contains: query.search, mode: "insensitive" } },
          { notes: { contains: query.search, mode: "insensitive" } },
        ],
      },
    ];
  }

  if (query.mine || !isInventoryAdmin(actor)) {
    Object.assign(where, mineStockWhere(actor));
  } else if (query.holderUserId) {
    where.holderUserId = query.holderUserId;
    // Holder drill-down without an explicit status = current stock only
    // (sold units clear holderUserId going forward; legacy sold rows may linger).
    if (!query.status) {
      where.status = { in: ["with_holder", "in_transit"] };
    }
  }
  if (query.intakeBatchId) {
    where.intakeBatchId = query.intakeBatchId;
  }

  const skip = (query.page - 1) * query.pageSize;
  const [total, rows] = await Promise.all([
    prisma.stockUnit.count({ where }),
    prisma.stockUnit.findMany({
      where,
      include: {
        type: { select: { id: true, key: true, label: true } },
        holder: { select: { id: true, name: true, email: true, role: true } },
        intakeBatch: {
          select: { id: true, label: true, receivedAt: true },
        },
      },
      orderBy: [
        { createdAt: query.sort === "oldest" ? "asc" : "desc" },
      ],
      skip,
      take: query.pageSize,
    }),
  ]);

  return {
    data: rows.map(toPublicUnit),
    page: query.page,
    pageSize: query.pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
  };
}

export async function getUnit(id: string, actor: AuthUser) {
  requireStockAccess(actor);
  const unit = await prisma.stockUnit.findUnique({
    where: { id },
    include: {
      type: { select: { id: true, key: true, label: true } },
      holder: { select: { id: true, name: true, email: true, role: true } },
      intakeBatch: {
        select: { id: true, label: true, receivedAt: true, supplierRef: true },
      },
      movements: {
        orderBy: { createdAt: "desc" },
        take: 100,
        include: {
          actor: { select: { id: true, name: true, email: true } },
        },
      },
    },
  });
  if (!unit) throw errors.notFound("Stock unit not found");
  if (!isInventoryAdmin(actor) && unit.holderUserId !== actor.id) {
    throw errors.forbidden("You can only view units assigned to you");
  }

  const holderIds = [
    ...new Set(
      unit.movements.flatMap((m) =>
        [m.fromHolderId, m.toHolderId].filter(Boolean) as string[],
      ),
    ),
  ];
  const holders = holderIds.length
    ? await prisma.user.findMany({
        where: { id: { in: holderIds } },
        select: { id: true, name: true, email: true },
      })
    : [];
  const holderById = new Map(holders.map((h) => [h.id, h]));

  const transferItems = await prisma.stockTransferItem.findMany({
    where: { unitId: unit.id },
    include: {
      transfer: {
        include: {
          toUser: { select: { id: true, name: true, email: true, role: true } },
          fromUser: {
            select: { id: true, name: true, email: true, role: true },
          },
          createdBy: { select: { id: true, name: true, email: true } },
          events: {
            orderBy: { createdAt: "asc" },
            include: {
              actor: { select: { id: true, name: true, email: true } },
            },
          },
        },
      },
    },
    orderBy: { createdAt: "desc" },
    take: 50,
  });

  return {
    ...toPublicUnit(unit),
    intakeBatch: unit.intakeBatch
      ? {
          id: unit.intakeBatch.id,
          label: unit.intakeBatch.label,
          receivedAt: unit.intakeBatch.receivedAt.toISOString(),
          supplierRef: unit.intakeBatch.supplierRef ?? undefined,
        }
      : undefined,
    movements: unit.movements.map((m) => ({
      id: m.id,
      type: m.type,
      fromHolderId: m.fromHolderId ?? undefined,
      toHolderId: m.toHolderId ?? undefined,
      fromHolder: m.fromHolderId
        ? holderById.get(m.fromHolderId) ?? undefined
        : undefined,
      toHolder: m.toHolderId
        ? holderById.get(m.toHolderId) ?? undefined
        : undefined,
      reasonCode: m.reasonCode ?? undefined,
      note: m.note ?? undefined,
      refType: m.refType ?? undefined,
      refId: m.refId ?? undefined,
      actor: m.actor,
      createdAt: m.createdAt.toISOString(),
    })),
    transferHistory: transferItems.map((item) => ({
      itemId: item.id,
      serial: item.serialSnapshot,
      decision: item.decision,
      decisionNote: item.decisionNote ?? undefined,
      condition: item.condition ?? undefined,
      transfer: {
        id: item.transfer.id,
        kind: item.transfer.kind,
        status: item.transfer.status,
        note: item.transfer.note ?? undefined,
        reasonCode: item.transfer.reasonCode ?? undefined,
        createdAt: item.transfer.createdAt.toISOString(),
        updatedAt: item.transfer.updatedAt.toISOString(),
        toUser: item.transfer.toUser
          ? {
              id: item.transfer.toUser.id,
              name: item.transfer.toUser.name,
              email: item.transfer.toUser.email,
              role: item.transfer.toUser.role,
            }
          : undefined,
        fromUser: item.transfer.fromUser
          ? {
              id: item.transfer.fromUser.id,
              name: item.transfer.fromUser.name,
              email: item.transfer.fromUser.email,
              role: item.transfer.fromUser.role,
            }
          : undefined,
        createdBy: item.transfer.createdBy,
        events: item.transfer.events.map((event) => ({
          id: event.id,
          type: event.type,
          note: event.note ?? undefined,
          revision: event.revision ?? undefined,
          actor: event.actor,
          createdAt: event.createdAt.toISOString(),
        })),
      },
    })),
  };
}

/**
 * Admin correction of unit serial / attributes / condition / notes.
 * Appends an `adjust` movement; does not rewrite transfer snapshots.
 */
export async function updateStockUnit(
  id: string,
  input: UpdateStockUnitInput,
  actor: AuthUser,
  meta?: RequestMeta,
) {
  requireAdmin(actor);

  const unit = await prisma.stockUnit.findUnique({
    where: { id },
    include: {
      type: true,
      holder: { select: { id: true, name: true, email: true, role: true } },
      intakeBatch: {
        select: { id: true, label: true, receivedAt: true },
      },
    },
  });
  if (!unit) throw errors.notFound("Stock unit not found");

  const changingIdentity =
    input.serial !== undefined ||
    input.attributes !== undefined ||
    input.condition !== undefined;

  if (changingIdentity) {
    if (!METADATA_EDITABLE_STATUSES.includes(unit.status)) {
      throw errors.badRequest(
        `Serial, attributes, and condition can only be edited while the unit is in warehouse, with a holder, or returned by a customer (current: ${unit.status})`,
      );
    }

    const [onOpenReturn, pendingAssignment] = await Promise.all([
      findUnitsOnOpenReturn([id]),
      prisma.stockTransferItem.findFirst({
        where: {
          unitId: id,
          transfer: { kind: "assignment", status: "pending" },
        },
        select: { id: true },
      }),
    ]);
    if (onOpenReturn.length > 0) {
      throw errors.conflict(
        "This unit is on an open return application — finish or cancel that return before editing",
      );
    }
    if (pendingAssignment || unit.status === "in_transit") {
      throw errors.conflict(
        "This unit is in transit on a pending assignment — wait for accept/decline before editing",
      );
    }
  } else if (input.notes !== undefined) {
    // Notes-only annotation is allowed in any status.
  }

  const changes: Record<string, { from: unknown; to: unknown }> = {};
  const data: Prisma.StockUnitUpdateInput = {};

  if (input.serial !== undefined) {
    const nextSerial = normalizeSerial(input.serial);
    if (nextSerial !== unit.serial) {
      const clash = await prisma.stockUnit.findFirst({
        where: {
          typeId: unit.typeId,
          serial: { equals: nextSerial, mode: "insensitive" },
          NOT: { id: unit.id },
        },
        select: { id: true },
      });
      if (clash) {
        throw errors.conflict(
          `Serial ${nextSerial} already exists for ${unit.type.label}`,
        );
      }
      changes.serial = { from: unit.serial, to: nextSerial };
      data.serial = nextSerial;
    }
  }

  if (input.attributes !== undefined) {
    const nextAttrs =
      input.attributes === null
        ? null
        : normalizeUnitAttributes(
            unit.type.attributesSchema,
            input.attributes,
            "Unit edit",
          );
    const prevAttrs =
      unit.attributes &&
      typeof unit.attributes === "object" &&
      !Array.isArray(unit.attributes)
        ? (unit.attributes as Record<string, unknown>)
        : null;
    const prevJson = JSON.stringify(prevAttrs ?? {});
    const nextJson = JSON.stringify(nextAttrs ?? {});
    if (prevJson !== nextJson) {
      changes.attributes = { from: prevAttrs, to: nextAttrs };
      data.attributes =
        nextAttrs === null
          ? Prisma.DbNull
          : (nextAttrs as Prisma.InputJsonValue);
    }
  }

  if (input.condition !== undefined) {
    const next = input.condition?.trim() || null;
    if (next !== unit.condition) {
      changes.condition = { from: unit.condition, to: next };
      data.condition = next;
    }
  }

  if (input.notes !== undefined) {
    const next = input.notes?.trim() || null;
    if (next !== unit.notes) {
      changes.notes = { from: unit.notes, to: next };
      data.notes = next;
    }
  }

  if (Object.keys(changes).length === 0) {
    throw errors.badRequest("No changes detected");
  }

  await prisma.$transaction(async (tx) => {
    await tx.stockUnit.update({
      where: { id: unit.id },
      data,
    });
    await tx.stockMovement.create({
      data: {
        unitId: unit.id,
        type: "adjust",
        fromHolderId: unit.holderUserId,
        toHolderId: unit.holderUserId,
        actorUserId: actor.id,
        reasonCode: input.reasonCode,
        note: [
          input.note.trim(),
          `Changes: ${JSON.stringify(changes)}`,
        ].join("\n"),
      },
    });
  });

  await writeAuditLog({
    actorUserId: actor.id,
    action: "stock.unit_update",
    objectType: "stock_unit",
    objectId: unit.id,
    summary: `${actor.name} corrected ${unit.type.label} ${changes.serial ? `${unit.serial}→${changes.serial.to}` : unit.serial} (${input.reasonCode}).`,
    ip: meta?.ip,
    userAgent: meta?.userAgent,
  });

  if (changes.attributes) {
    const nextAttrs = changes.attributes.to as Record<string, string> | null;
    await promoteCustomAttributeOptions(
      [
        {
          type: {
            id: unit.type.id,
            key: unit.type.key,
            attributesSchema: unit.type.attributesSchema,
          },
          attributes: nextAttrs,
        },
      ],
      actor,
      meta,
    );
  }

  return getUnit(unit.id, actor);
}

/** Counts for the signed-in holder's My stock page. */
export async function getMyStockOverview(actor: AuthUser) {
  requireStockAccess(actor);
  const scope = mineStockWhere(actor);

  const grouped = await prisma.stockUnit.groupBy({
    by: ["status"],
    where: scope,
    _count: { _all: true },
  });
  const byStatus: Record<string, number> = {};
  for (const row of grouped) {
    byStatus[row.status] = row._count._all;
  }

  const byTypeRows = await prisma.stockUnit.groupBy({
    by: ["typeId", "status"],
    where: scope,
    _count: { _all: true },
  });
  const types = await prisma.stockItemType.findMany({
    where: { enabled: true },
    orderBy: [{ sortOrder: "asc" }, { label: "asc" }],
  });
  const byType = types
    .map((t) => {
      const counts: Record<string, number> = {};
      let typeTotal = 0;
      for (const row of byTypeRows) {
        if (row.typeId !== t.id) continue;
        counts[row.status] = row._count._all;
        typeTotal += row._count._all;
      }
      return {
        type: { id: t.id, key: t.key, label: t.label },
        total: typeTotal,
        byStatus: counts,
      };
    })
    .filter((row) => row.total > 0);

  const [pendingIncoming, pendingOutgoing, pendingQtyTransfers, holderBalances] =
    await Promise.all([
      prisma.stockTransfer.count({
        where: {
          kind: "assignment",
          status: "pending",
          toUserId: actor.id,
        },
      }),
      prisma.stockTransfer.count({
        where: {
          kind: "assignment",
          status: "pending",
          fromUserId: actor.id,
        },
      }),
      // Quantity SIMs pending accept — reserved at warehouse, not yet on-hand.
      prisma.stockTransfer.findMany({
        where: {
          kind: "assignment",
          status: "pending",
          toUserId: actor.id,
          quantity: { not: null },
          typeId: { not: null },
        },
        select: { quantity: true, typeId: true },
      }),
      prisma.stockBalance.findMany({
        where: {
          holderUserId: actor.id,
          quantity: { gt: 0 },
          type: { trackingMode: "quantity", enabled: true },
        },
        include: { type: { select: { id: true, key: true, label: true } } },
      }),
    ]);

  let qtyPending = 0;
  const pendingQtyByType = new Map<string, number>();
  for (const row of pendingQtyTransfers) {
    const q = row.quantity ?? 0;
    qtyPending += q;
    if (row.typeId) {
      pendingQtyByType.set(
        row.typeId,
        (pendingQtyByType.get(row.typeId) ?? 0) + q,
      );
    }
  }

  let qtyHeld = 0;
  const quantityBalances = holderBalances.map((bal) => {
    const available = Math.max(0, bal.quantity - bal.reservedQuantity);
    qtyHeld += available;
    return {
      type: bal.type,
      quantity: available,
    };
  });

  const withHolderSerialized = byStatus.with_holder ?? 0;
  const inTransitSerialized = byStatus.in_transit ?? 0;

  const byTypeWithQty = [...byType];
  for (const bal of holderBalances) {
    const available = Math.max(0, bal.quantity - bal.reservedQuantity);
    const existing = byTypeWithQty.find((row) => row.type.id === bal.typeId);
    if (existing) {
      existing.total += available;
      existing.byStatus = {
        ...existing.byStatus,
        with_holder: (existing.byStatus.with_holder ?? 0) + available,
      };
    } else {
      byTypeWithQty.push({
        type: bal.type,
        total: available,
        byStatus: { with_holder: available },
      });
    }
  }
  for (const [typeId, pending] of pendingQtyByType) {
    const type = types.find((t) => t.id === typeId);
    if (!type) continue;
    const existing = byTypeWithQty.find((row) => row.type.id === typeId);
    if (existing) {
      existing.total += pending;
      existing.byStatus = {
        ...existing.byStatus,
        in_transit: (existing.byStatus.in_transit ?? 0) + pending,
      };
    } else {
      byTypeWithQty.push({
        type: { id: type.id, key: type.key, label: type.label },
        total: pending,
        byStatus: { in_transit: pending },
      });
    }
  }

  // Total / on-hand = accepted only. In-transit (serialized + pending qty) is separate.
  return {
    total: withHolderSerialized + qtyHeld,
    byStatus: {
      in_warehouse: byStatus.in_warehouse ?? 0,
      in_transit: inTransitSerialized + qtyPending,
      with_holder: withHolderSerialized + qtyHeld,
      sold: byStatus.sold ?? 0,
      returned_by_customer: byStatus.returned_by_customer ?? 0,
      damaged: byStatus.damaged ?? 0,
      returned_to_supplier: byStatus.returned_to_supplier ?? 0,
      written_off: byStatus.written_off ?? 0,
    },
    byType: byTypeWithQty,
    quantityBalances,
    pendingIncoming,
    pendingOutgoing,
  };
}
