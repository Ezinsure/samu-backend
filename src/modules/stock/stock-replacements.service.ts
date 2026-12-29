import { randomUUID } from "node:crypto";
import {
  Prisma,
  type DeviceReplacementReason,
  type StockItemType,
  type StockUnit,
} from "@prisma/client";
import { writeAuditLog } from "../../lib/audit.js";
import { errors } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { prisma } from "../../lib/prisma.js";
import type { AuthUser } from "../../types/express.js";
import {
  createNotifications,
  type CreateNotificationInput,
} from "../notifications/notifications.service.js";
import {
  bindSerialFromHolderBalance,
  getAvailableQuantity,
  isQuantityTracked,
} from "./stock-balance.service.js";
import {
  findCurrentSimSerial,
  type ReplacementClient,
} from "./stock-replacement-client.js";
import { inspectOldDevice } from "./stock-replacement-lookup.js";
import {
  canSeeClientContact,
  maskPhone,
  type OldDevicePlan,
} from "./stock-replacement-policy.js";
import type { CreateReplacementInput } from "./stock-replacements.schemas.js";
import type { ReplaceUnitInput } from "./stock.schemas.js";
import { findUnitsOnOpenReturn } from "./stock-returns.service.js";
import { normalizeSerial } from "./stock-serial.js";

type RequestMeta = { ip?: string; userAgent?: string };

type SwapInput = Omit<CreateReplacementInput, "reason"> & {
  reason: DeviceReplacementReason | null;
};

type SwapOptions = {
  idempotencyKey?: string;
  meta?: RequestMeta;
  /** Only for the old endpoint, which never asked for a client. */
  allowUnknownClient?: boolean;
};

/** Generous for a slow connection, but never holds row locks for long. */
const TRANSACTION_LIMITS = { maxWait: 10_000, timeout: 20_000 };

const SIM_TYPE_KEY = "sim_4g";

/** Same shape as a validation error, so a form can show it beside the field. */
const fieldError = (field: "oldSerial" | "note" | "client" | "sim", message: string) =>
  errors.badRequest(message, {
    formErrors: [],
    fieldErrors: { [field]: [message] },
  });

/* -------------------------------------------------------------------------- */
/* Checks, all made before anything is written                                 */
/* -------------------------------------------------------------------------- */

/** The device going out must really be in the hands of whoever gives it. */
async function loadNewDevice(unitId: string, actor: AuthUser) {
  const unit = await prisma.stockUnit.findUnique({
    where: { id: unitId },
    include: { type: true },
  });
  if (!unit) throw errors.notFound("The new device was not found");
  if (actor.role !== "ADMIN" && unit.holderUserId !== actor.id) {
    throw errors.forbidden("The new device is not in your stock");
  }
  if (isQuantityTracked(unit.type)) {
    throw errors.badRequest("Choose a device, not a SIM card");
  }
  const { holderUserId } = unit;
  if (unit.status !== "with_holder" || !holderUserId) {
    throw errors.badRequest(
      `${unit.serial} is not available to hand out. Choose another device.`,
    );
  }
  if ((await findUnitsOnOpenReturn([unit.id])).length > 0) {
    throw errors.conflict(
      `${unit.serial} is on an open return to the office. Choose another device.`,
    );
  }
  return { ...unit, holderUserId };
}

/** Work out the optional SIM change. Returns null when the client keeps it. */
async function planSimChange(
  sim: SwapInput["sim"],
  client: ReplacementClient,
  holderUserId: string,
) {
  if (!sim) return null;
  const type = await prisma.stockItemType.findUnique({
    where: { key: SIM_TYPE_KEY },
  });
  if (!type) throw errors.badRequest("SIM cards are not set up in stock");

  const known =
    sim.oldSerial ?? (await findCurrentSimSerial(prisma, client));
  const oldSerial = known ? normalizeSerial(known) : null;
  if (oldSerial === sim.newSerial) {
    throw fieldError("sim", "The new SIM is the one being replaced");
  }
  if ((await getAvailableQuantity(prisma, type.id, holderUserId)) < 1) {
    throw errors.badRequest("There are no SIM cards left in this stock");
  }
  const oldUnit = oldSerial
    ? await prisma.stockUnit.findUnique({
        where: { typeId_serial: { typeId: type.id, serial: oldSerial } },
        select: { id: true },
      })
    : null;
  return { type, newSerial: sim.newSerial, oldSerial, oldUnitId: oldUnit?.id };
}

async function planSwap(
  input: SwapInput,
  actor: AuthUser,
  options: SwapOptions,
) {
  const newUnit = await loadNewDevice(input.newUnitId, actor);
  if (newUnit.serial === input.oldSerial) {
    throw fieldError("oldSerial", "The old and new device are the same");
  }

  const old = await inspectOldDevice(
    {
      type: newUnit.type,
      serial: input.oldSerial,
      clientRef: input.clientRef,
    },
    actor,
  );
  if (old.plan.action === "blocked") throw errors.conflict(old.plan.reason);
  if (old.plan.needsExplanation && !input.note) {
    throw fieldError(
      "note",
      "Stock shows this device was not with a client. Explain how you received it.",
    );
  }

  const client: ReplacementClient = {
    ...old.client,
    clientName: input.client?.name ?? old.client.clientName,
    clientPhone: input.client?.phone ?? old.client.clientPhone,
  };
  if (
    !options.allowUnknownClient &&
    (!client.clientName || !client.clientPhone)
  ) {
    throw fieldError("client", "Enter the client's name and phone number");
  }

  return {
    newUnit,
    oldUnit: old.unit,
    oldPlan: old.plan,
    client,
    soldBy: old.soldBy,
    ledgerRef: ledgerRefFor(input, old.handover, client),
    sim: await planSimChange(input.sim, client, newUnit.holderUserId),
  };
}

type SwapPlan = Awaited<ReturnType<typeof planSwap>>;

/** Keep ledger entries pointing at the sale or log the client came from. */
function ledgerRefFor(
  input: SwapInput,
  handover: { refType: string | null; refId: string | null } | null,
  client: ReplacementClient,
): { refType: string | null; refId: string | null } {
  if (input.clientRef) {
    return { refType: input.clientRef.type, refId: input.clientRef.id };
  }
  if (handover?.refId) {
    return { refType: handover.refType, refId: handover.refId };
  }
  if (client.saleId) return { refType: "sale", refId: client.saleId };
  if (client.evidenceClientId) {
    return { refType: "coa_evidence_client", refId: client.evidenceClientId };
  }
  return { refType: null, refId: null };
}

/* -------------------------------------------------------------------------- */
/* Writes, all inside one transaction                                          */
/* -------------------------------------------------------------------------- */

/** Move the collected device to faulty, creating it when SAMU never had it. */
async function collectOldDevice(
  tx: Prisma.TransactionClient,
  swap: {
    id: string;
    serial: string;
    type: StockItemType;
    unit: StockUnit | null;
    plan: Exclude<OldDevicePlan, { action: "blocked" }>;
    /** Whose stock the new device left; the faulty one stays with them. */
    holderUserId: string;
    note: string | null;
  },
): Promise<string> {
  const { unit, plan } = swap;
  if (!unit) {
    const created = await tx.stockUnit.create({
      data: {
        typeId: swap.type.id,
        serial: swap.serial,
        status: "damaged",
        holderUserId: swap.holderUserId,
        replacementId: swap.id,
        condition: "faulty_replacement",
        notes: swap.note ?? "Device from before SAMU, collected in a swap",
      },
      select: { id: true },
    });
    return created.id;
  }

  // A device already in the faulty queue stays wherever the office has it.
  const staysPut = plan.action === "link" && !plan.needsExplanation;
  const updated = await tx.stockUnit.updateMany({
    // Matches only if nothing changed since the checks above were made.
    where: {
      id: unit.id,
      status: unit.status,
      holderUserId: unit.holderUserId,
      replacementId: unit.replacementId,
      updatedAt: unit.updatedAt,
    },
    data: {
      status: "damaged",
      holderUserId: staysPut ? unit.holderUserId : swap.holderUserId,
      replacementId: swap.id,
      condition: unit.condition ?? "faulty_replacement",
      notes: swap.note ?? unit.notes,
    },
  });
  if (updated.count !== 1) {
    throw errors.conflict(
      `${unit.serial} was just changed by someone else. Check it again.`,
    );
  }
  return unit.id;
}

/** Ledger entries for both devices, in the order things happened. */
function swapMovements(
  plan: SwapPlan,
  oldUnitId: string,
  actorUserId: string,
  note: string | null,
): Prisma.StockMovementCreateManyInput[] {
  const { newUnit, oldUnit, oldPlan, ledgerRef } = plan;
  const common = { actorUserId, ...ledgerRef };
  const collected = {
    ...common,
    unitId: oldUnitId,
    fromHolderId: null,
    toHolderId: newUnit.holderUserId,
  };

  const movements: Prisma.StockMovementCreateManyInput[] = [
    {
      ...common,
      unitId: newUnit.id,
      type: "replacement",
      fromHolderId: newUnit.holderUserId,
      toHolderId: null,
      reasonCode: "device_replacement",
      note: note ?? "Replacement outbound to customer",
    },
  ];
  if (oldPlan.needsExplanation) {
    movements.push({
      ...common,
      unitId: oldUnitId,
      type: "adjust",
      fromHolderId: oldUnit?.holderUserId ?? null,
      toHolderId: null,
      reasonCode: "stock_correction",
      note,
    });
  }
  // Skip when an earlier customer return is already in the ledger.
  if (oldPlan.action !== "link" && oldUnit?.status !== "returned_by_customer") {
    movements.push({
      ...collected,
      type: "customer_return",
      reasonCode: "faulty",
      note: note ?? "Collected from the client in a swap",
    });
  }
  movements.push({
    ...collected,
    type: "replacement",
    reasonCode: "device_replacement",
    note: `Replaced by ${newUnit.serial}`,
  });

  // One insert gives every row the same time, so space them to keep the order.
  const now = Date.now();
  return movements.map((movement, index) => ({
    ...movement,
    createdAt: new Date(now + index),
  }));
}

/** Give the client a new SIM and retire the old one. Returns the new unit id. */
async function changeSim(
  tx: Prisma.TransactionClient,
  plan: SwapPlan,
  swap: { id: string; actor: AuthUser; note: string | null },
): Promise<string | null> {
  const { sim, newUnit, ledgerRef } = plan;
  if (!sim) return null;

  const issued = await bindSerialFromHolderBalance(tx, {
    type: sim.type,
    holderUserId: newUnit.holderUserId,
    serial: sim.newSerial,
    actor: swap.actor,
    ...ledgerRef,
    note: swap.note ?? undefined,
    purpose: "replacement",
    replacementId: swap.id,
  });

  if (sim.oldUnitId) {
    const retired = await tx.stockUnit.updateMany({
      where: { id: sim.oldUnitId, status: "sold" },
      data: { status: "replaced_out", replacementId: swap.id },
    });
    if (retired.count === 1) {
      await tx.stockMovement.create({
        data: {
          unitId: sim.oldUnitId,
          type: "replacement",
          actorUserId: swap.actor.id,
          reasonCode: "sim_change",
          note: `Replaced by ${sim.newSerial}`,
          ...ledgerRef,
        },
      });
    }
  }
  return issued.id;
}

async function saveSwap(
  plan: SwapPlan,
  input: SwapInput,
  actor: AuthUser,
  idempotencyKey?: string,
): Promise<string> {
  const id = `repl_${randomUUID()}`;
  const note = input.note || null;
  const { newUnit, oldUnit } = plan;

  await prisma.$transaction(async (tx) => {
    const handedOut = await tx.stockUnit.updateMany({
      where: {
        id: newUnit.id,
        status: "with_holder",
        holderUserId: newUnit.holderUserId,
      },
      data: { status: "sold", holderUserId: null, replacementId: id },
    });
    if (handedOut.count !== 1) {
      throw errors.conflict(
        `${newUnit.serial} was just used by someone else. Choose another device.`,
      );
    }

    const oldUnitId = await collectOldDevice(tx, {
      id,
      serial: input.oldSerial,
      type: newUnit.type,
      unit: oldUnit,
      plan: plan.oldPlan,
      holderUserId: newUnit.holderUserId,
      note,
    });
    await tx.stockMovement.createMany({
      data: swapMovements(plan, oldUnitId, actor.id, note),
    });
    const newSimUnitId = await changeSim(tx, plan, { id, actor, note });

    const { ownerUserId: _owner, ...client } = plan.client;
    await tx.deviceReplacement.create({
      data: {
        id,
        newUnitId: newUnit.id,
        oldUnitId,
        oldUnitPriorStatus: oldUnit?.status ?? null,
        oldUnitPriorHolderId: oldUnit?.holderUserId ?? null,
        newSimUnitId,
        oldSimSerial: plan.sim?.oldSerial ?? null,
        ...client,
        reason: input.reason,
        note,
        performedByUserId: actor.id,
        issuedFromUserId: newUnit.holderUserId,
        soldByUserId: plan.soldBy?.id ?? null,
        idempotencyKey: idempotencyKey ?? null,
      },
    });
  }, TRANSACTION_LIMITS);

  return id;
}

/* -------------------------------------------------------------------------- */
/* After the swap                                                              */
/* -------------------------------------------------------------------------- */

/** Best effort: the swap is already saved, so a failure here is only logged. */
async function notifyAboutSwap(plan: SwapPlan, oldSerial: string, actor: AuthUser) {
  const { newUnit, oldUnit, oldPlan, soldBy, client } = plan;
  const message = (
    userId: string,
    title: string,
    body: string,
    href: string,
  ): CreateNotificationInput => ({
    userId,
    type: "stock.replacement",
    title,
    body,
    href,
  });

  try {
    // The first message for a person wins, so the most specific come first.
    const messages: CreateNotificationInput[] = [];
    if (oldPlan.recordsWereWrong) {
      if (oldUnit?.holderUserId) {
        messages.push(
          message(
            oldUnit.holderUserId,
            "A device left your stock",
            `${actor.name} collected ${oldSerial} from a client, but it was recorded in your stock. It is now faulty and under their name.`,
            "/my-stock",
          ),
        );
      }
      const admins = await prisma.user.findMany({
        where: { role: "ADMIN", status: "active" },
        select: { id: true },
      });
      for (const admin of admins) {
        messages.push(
          message(
            admin.id,
            "Stock records did not match",
            `${actor.name} collected ${oldSerial} from a client, but stock did not show it there. Please check.`,
            oldUnit ? `/inventory/${oldUnit.id}` : "/inventory/faulty",
          ),
        );
      }
    }
    if (soldBy?.status === "active") {
      messages.push(
        message(
          soldBy.id,
          "Your client's device was replaced",
          `${actor.name} replaced ${oldSerial} with ${newUnit.serial} for ${client.clientName ?? "your client"}. Your original record is unchanged.`,
          "/my-stock",
        ),
      );
    }
    messages.push(
      message(
        newUnit.holderUserId,
        "A device was issued from your stock",
        `${actor.name} gave ${newUnit.serial} to a client. The faulty ${oldSerial} is now under your name.`,
        "/my-stock",
      ),
    );

    const seen = new Set([actor.id]);
    await createNotifications(
      messages.filter(({ userId }) => {
        if (seen.has(userId)) return false;
        seen.add(userId);
        return true;
      }),
    );
  } catch (error) {
    logger.warn({ err: error }, "Failed to send replacement notifications");
  }
}

const REPLACEMENT_VIEW = {
  newUnit: { select: { id: true, serial: true, status: true } },
  oldUnit: { select: { id: true, serial: true, status: true } },
  newSimUnit: { select: { serial: true } },
} satisfies Prisma.DeviceReplacementInclude;

type ReplacementRow = Prisma.DeviceReplacementGetPayload<{
  include: typeof REPLACEMENT_VIEW;
}>;

function toPublicReplacement(row: ReplacementRow, actor: AuthUser) {
  const showContact = canSeeClientContact(actor, row);
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    newUnit: row.newUnit,
    oldUnit: { ...row.oldUnit, wasUnknown: row.oldUnitPriorStatus === null },
    client: {
      name: row.clientName,
      phone:
        row.clientPhone && !showContact
          ? maskPhone(row.clientPhone)
          : row.clientPhone,
      phoneMasked: Boolean(row.clientPhone) && !showContact,
    },
    /** Null when the client kept their SIM. */
    sim: row.newSimUnit
      ? {
          newSerial: row.newSimUnit.serial,
          oldSerial: showContact ? row.oldSimSerial : null,
        }
      : null,
    reason: row.reason,
    note: row.note,
  };
}

/** The user's own earlier swap with this key, if the request is a repeat. */
async function findRepeat(
  input: SwapInput,
  actor: AuthUser,
  idempotencyKey: string | undefined,
): Promise<ReplacementRow | null> {
  if (!idempotencyKey) return null;
  const row = await prisma.deviceReplacement.findUnique({
    where: {
      performedByUserId_idempotencyKey: {
        performedByUserId: actor.id,
        idempotencyKey,
      },
    },
    include: REPLACEMENT_VIEW,
  });
  if (!row) return null;

  const sameRequest =
    row.newUnitId === input.newUnitId &&
    row.oldUnit.serial === input.oldSerial &&
    (row.newSimUnit?.serial ?? null) === (input.sim?.newSerial ?? null);
  if (!sameRequest) {
    throw errors.conflict("This request key was already used for another swap");
  }
  return row;
}

/** Two people saved at once: say so, instead of a database error. */
function explainClash(error: unknown): unknown {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    // Unique constraint, or a transaction that lost to another one.
    (error.code === "P2002" || error.code === "P2034")
  ) {
    return errors.conflict(
      "Someone else just recorded one of these devices. Check the serials again.",
    );
  }
  return error;
}

async function performSwap(
  input: SwapInput,
  actor: AuthUser,
  options: SwapOptions,
): Promise<{ row: ReplacementRow; repeated: boolean }> {
  const earlier = await findRepeat(input, actor, options.idempotencyKey);
  if (earlier) return { row: earlier, repeated: true };

  let plan: SwapPlan;
  let id: string;
  try {
    plan = await planSwap(input, actor, options);
    id = await saveSwap(plan, input, actor, options.idempotencyKey);
  } catch (error) {
    // The same request may have been sent twice at once and the other one won.
    const winner = await findRepeat(input, actor, options.idempotencyKey);
    if (winner) return { row: winner, repeated: true };
    throw explainClash(error);
  }

  await Promise.all([
    writeAuditLog({
      actorUserId: actor.id,
      action: "stock.replace",
      objectType: "stock_unit",
      objectId: plan.newUnit.id,
      summary: `${actor.name} replaced ${input.oldSerial} with ${plan.newUnit.serial}${plan.sim ? ` and changed the SIM to ${plan.sim.newSerial}` : ""} (${id}).`,
      ip: options.meta?.ip,
      userAgent: options.meta?.userAgent,
    }),
    notifyAboutSwap(plan, input.oldSerial, actor),
  ]);

  const row = await prisma.deviceReplacement.findUniqueOrThrow({
    where: { id },
    include: REPLACEMENT_VIEW,
  });
  return { row, repeated: false };
}

/**
 * Swap a client's faulty device for one from stock: the new device goes to the
 * client, the old one becomes faulty, and no sale or client is created.
 * Everything is saved together or not at all.
 */
export async function createReplacement(
  input: CreateReplacementInput,
  actor: AuthUser,
  options: { idempotencyKey?: string; meta?: RequestMeta } = {},
) {
  const { row, repeated } = await performSwap(input, actor, options);
  return { replacement: toPublicReplacement(row, actor), repeated };
}

/**
 * The old `POST /stock/units/replace`, kept until the new screen replaces the
 * current form. It follows the same rules, but has no reason or client fields.
 */
export async function replaceUnit(
  input: ReplaceUnitInput,
  actor: AuthUser,
  meta?: RequestMeta,
) {
  let oldSerial = input.oldSerialManual ?? "";
  if (input.oldUnitId) {
    const [oldUnit, newUnit] = await Promise.all([
      prisma.stockUnit.findUnique({ where: { id: input.oldUnitId } }),
      prisma.stockUnit.findUnique({ where: { id: input.newUnitId } }),
    ]);
    if (!oldUnit) throw errors.notFound("Old stock unit not found");
    if (newUnit && newUnit.typeId !== oldUnit.typeId) {
      throw errors.badRequest("Both devices must be of the same type");
    }
    oldSerial = oldUnit.serial;
  }

  const { row } = await performSwap(
    {
      newUnitId: input.newUnitId,
      oldSerial: normalizeSerial(oldSerial),
      clientRef:
        input.clientRefType && input.clientRefId
          ? { type: input.clientRefType, id: input.clientRefId }
          : undefined,
      reason: null,
      note: input.note?.trim() || undefined,
    },
    actor,
    { meta, allowUnknownClient: true },
  );

  return {
    replacementId: row.id,
    newUnit: row.newUnit,
    oldUnit: row.oldUnit,
    message:
      "Replacement recorded. The new device is with the client and the old one is marked faulty.",
  };
}
