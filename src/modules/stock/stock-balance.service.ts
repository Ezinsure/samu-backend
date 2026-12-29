import {
  Prisma,
  type StockBalanceMovementKind,
  type StockItemType,
} from "@prisma/client";
import { errors } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import type { AuthUser } from "../../types/express.js";
import { normalizeSerial } from "./stock-serial.js";

type Db = Prisma.TransactionClient | typeof prisma;

export const WAREHOUSE_SCOPE = "warehouse";

export function scopeKeyForHolder(holderUserId: string | null | undefined): string {
  return holderUserId ? holderUserId : WAREHOUSE_SCOPE;
}

export function isQuantityTracked(
  type: Pick<StockItemType, "trackingMode" | "key">,
): boolean {
  if (type.key === "sim_4g") return true;
  return type.trackingMode === "quantity";
}

async function getOrCreateBalance(
  db: Db,
  typeId: string,
  holderUserId: string | null,
) {
  const scopeKey = scopeKeyForHolder(holderUserId);
  const existing = await db.stockBalance.findUnique({
    where: { typeId_scopeKey: { typeId, scopeKey } },
  });
  if (existing) return existing;
  return db.stockBalance.create({
    data: {
      typeId,
      holderUserId,
      scopeKey,
      quantity: 0,
      reservedQuantity: 0,
    },
  });
}

export async function getAvailableQuantity(
  db: Db,
  typeId: string,
  holderUserId: string | null,
): Promise<number> {
  const scopeKey = scopeKeyForHolder(holderUserId);
  const row = await db.stockBalance.findUnique({
    where: { typeId_scopeKey: { typeId, scopeKey } },
    select: { quantity: true, reservedQuantity: true },
  });
  if (!row) return 0;
  return Math.max(0, row.quantity - row.reservedQuantity);
}

export async function creditBalance(
  db: Db,
  input: {
    typeId: string;
    holderUserId: string | null;
    quantity: number;
    kind: StockBalanceMovementKind;
    actorUserId: string;
    fromHolderId?: string | null;
    toHolderId?: string | null;
    reasonCode?: string;
    note?: string | null;
    refType?: string;
    refId?: string;
    serialBound?: string;
    unitId?: string;
  },
) {
  if (input.quantity <= 0) {
    throw errors.badRequest("Quantity must be positive");
  }
  const balance = await getOrCreateBalance(db, input.typeId, input.holderUserId);
  await db.stockBalance.update({
    where: { id: balance.id },
    data: { quantity: { increment: input.quantity } },
  });
  await db.stockBalanceMovement.create({
    data: {
      typeId: input.typeId,
      quantity: input.quantity,
      kind: input.kind,
      fromHolderId: input.fromHolderId ?? null,
      toHolderId: input.toHolderId ?? input.holderUserId,
      actorUserId: input.actorUserId,
      reasonCode: input.reasonCode ?? null,
      note: input.note ?? null,
      refType: input.refType ?? null,
      refId: input.refId ?? null,
      serialBound: input.serialBound ?? null,
      unitId: input.unitId ?? null,
    },
  });
}

export async function debitBalance(
  db: Db,
  input: {
    typeId: string;
    holderUserId: string | null;
    quantity: number;
    kind: StockBalanceMovementKind;
    actorUserId: string;
    fromHolderId?: string | null;
    toHolderId?: string | null;
    reasonCode?: string;
    note?: string | null;
    refType?: string;
    refId?: string;
    serialBound?: string;
    unitId?: string;
    /** When true, ignore reserved qty (e.g. releasing reservation on accept). */
    allowReserved?: boolean;
  },
) {
  if (input.quantity <= 0) {
    throw errors.badRequest("Quantity must be positive");
  }
  const balance = await getOrCreateBalance(db, input.typeId, input.holderUserId);
  const available = input.allowReserved
    ? balance.quantity
    : balance.quantity - balance.reservedQuantity;
  if (available < input.quantity) {
    throw errors.badRequest(
      `Insufficient stock: need ${input.quantity}, available ${Math.max(0, available)}`,
    );
  }
  // The database checks the quantity again while it subtracts, so two requests
  // at the same moment cannot both take the last item.
  const reserved = input.allowReserved
    ? Prisma.sql`0`
    : Prisma.sql`"reserved_quantity"`;
  const debited = await db.$executeRaw`
    UPDATE "stock_balances"
    SET "quantity" = "quantity" - ${input.quantity}, "updated_at" = NOW()
    WHERE "id" = ${balance.id}
      AND "quantity" - ${reserved} >= ${input.quantity}
  `;
  if (debited !== 1) {
    throw errors.conflict("This stock was just used. Refresh and try again.");
  }
  return db.stockBalanceMovement.create({
    data: {
      typeId: input.typeId,
      quantity: input.quantity,
      kind: input.kind,
      fromHolderId: input.fromHolderId ?? input.holderUserId,
      toHolderId: input.toHolderId ?? null,
      actorUserId: input.actorUserId,
      reasonCode: input.reasonCode ?? null,
      note: input.note ?? null,
      refType: input.refType ?? null,
      refId: input.refId ?? null,
      serialBound: input.serialBound ?? null,
      unitId: input.unitId ?? null,
    },
  });
}

/** Reserve warehouse qty for a pending quantity assignment. */
export async function reserveWarehouse(
  db: Db,
  typeId: string,
  quantity: number,
) {
  const balance = await getOrCreateBalance(db, typeId, null);
  const available = balance.quantity - balance.reservedQuantity;
  if (available < quantity) {
    throw errors.badRequest(
      `Only ${Math.max(0, available)} warehouse unit(s) available for this type`,
    );
  }
  await db.stockBalance.update({
    where: { id: balance.id },
    data: { reservedQuantity: { increment: quantity } },
  });
}

export async function releaseWarehouseReservation(
  db: Db,
  typeId: string,
  quantity: number,
) {
  const balance = await getOrCreateBalance(db, typeId, null);
  const release = Math.min(quantity, balance.reservedQuantity);
  if (release <= 0) return;
  await db.stockBalance.update({
    where: { id: balance.id },
    data: { reservedQuantity: { decrement: release } },
  });
}

/** Reserve holder qty for a pending peer assignment (TC/COA → TC/COA). */
export async function reserveHolder(
  db: Db,
  typeId: string,
  holderUserId: string,
  quantity: number,
) {
  const balance = await getOrCreateBalance(db, typeId, holderUserId);
  const available = balance.quantity - balance.reservedQuantity;
  if (available < quantity) {
    throw errors.badRequest(
      `Only ${Math.max(0, available)} unit(s) available on your stock for this type`,
    );
  }
  await db.stockBalance.update({
    where: { id: balance.id },
    data: { reservedQuantity: { increment: quantity } },
  });
}

export async function releaseHolderReservation(
  db: Db,
  typeId: string,
  holderUserId: string,
  quantity: number,
) {
  const balance = await getOrCreateBalance(db, typeId, holderUserId);
  const release = Math.min(quantity, balance.reservedQuantity);
  if (release <= 0) return;
  await db.stockBalance.update({
    where: { id: balance.id },
    data: { reservedQuantity: { decrement: release } },
  });
}

/**
 * Consume 1 from holder quantity balance and create a sold StockUnit with the
 * provided serial (bound at sale / activation).
 *
 * With `purpose: "replacement"` the client is changing SIM: stock drops the same
 * way, but nothing in the ledger says a sale was made.
 */
export async function bindSerialFromHolderBalance(
  db: Db,
  input: {
    type: StockItemType;
    holderUserId: string;
    serial: string;
    actor: AuthUser;
    refType: string | null;
    refId: string | null;
    note?: string;
    intakeBatchId?: string | null;
    purpose?: "sale" | "replacement";
    replacementId?: string;
  },
) {
  const isSale = input.purpose !== "replacement";
  const reasonCode = isSale ? "field_sale" : "sim_change";
  if (!isQuantityTracked(input.type)) {
    throw errors.badRequest(`${input.type.label} is not quantity-tracked`);
  }
  const serial = normalizeSerial(input.serial);
  if (serial.length < 3) {
    throw errors.badRequest("SIM serial is too short");
  }

  const existing = await db.stockUnit.findUnique({
    where: {
      typeId_serial: { typeId: input.type.id, serial },
    },
    select: { id: true },
  });
  if (existing) {
    throw errors.conflict(`Serial ${serial} is already in stock`);
  }

  const debit = await debitBalance(db, {
    typeId: input.type.id,
    holderUserId: input.holderUserId,
    quantity: 1,
    kind: isSale ? "sell" : "adjust",
    actorUserId: input.actor.id,
    fromHolderId: input.holderUserId,
    toHolderId: null,
    reasonCode,
    note: input.note ?? null,
    refType: input.refType ?? undefined,
    refId: input.refId ?? undefined,
    serialBound: serial,
  });

  const unit = await db.stockUnit.create({
    data: {
      typeId: input.type.id,
      serial,
      status: "sold",
      holderUserId: null,
      intakeBatchId: input.intakeBatchId ?? null,
      replacementId: input.replacementId ?? null,
      notes: input.note?.trim() || null,
    },
    include: { type: true },
  });

  await db.stockMovement.create({
    data: {
      unitId: unit.id,
      type: isSale ? "sale" : "replacement",
      fromHolderId: input.holderUserId,
      toHolderId: null,
      actorUserId: input.actor.id,
      reasonCode,
      note: input.note ?? null,
      refType: input.refType,
      refId: input.refId,
    },
  });

  await db.stockBalanceMovement.update({
    where: { id: debit.id },
    data: { unitId: unit.id },
  });

  return unit;
}

export async function listBalancesForOverview() {
  return prisma.stockBalance.findMany({
    include: {
      type: { select: { id: true, key: true, label: true, trackingMode: true } },
      holder: { select: { id: true, name: true, email: true, role: true } },
    },
  });
}
