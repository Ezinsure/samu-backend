import type { Prisma, StockItemType, StockUnitStatus } from "@prisma/client";
import { writeAuditLog } from "../../lib/audit.js";
import { errors } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import type { AuthUser } from "../../types/express.js";
import {
  findCurrentSimSerial,
  findLogByTypedSerial,
  resolveReplacementClient,
  type ClientRef,
} from "./stock-replacement-client.js";
import {
  canSeeClientContact,
  maskPhone,
  planOldDevice,
} from "./stock-replacement-policy.js";
import type { LookupReplacementQuery } from "./stock-replacements.schemas.js";
import { findUnitsOnOpenReturn } from "./stock-returns.service.js";

type RequestMeta = { ip?: string; userAgent?: string };

/** The ledger entry that gives a device to a client. */
const HANDED_TO_CLIENT: Prisma.StockMovementWhereInput = {
  type: { in: ["sale", "replacement"] },
  fromHolderId: { not: null },
};

/** Ledger entries that put a device back into circulation afterwards. */
const BACK_IN_STOCK: Prisma.StockMovementWhereInput = {
  OR: [
    { type: { in: ["assign", "accept"] } },
    { type: "adjust", reasonCode: "sale_restored" },
  ],
};

/** Statuses in which a device still belongs to its last client's story. */
const TIED_TO_CLIENT: StockUnitStatus[] = [
  "sold",
  "returned_by_customer",
  "damaged",
];

/** The device's place in the ledger: who gave it to which client, and when. */
async function readHandover(unit: { id: string; status: StockUnitStatus }) {
  const unitId = unit.id;
  const [lastHandover, lastSwap] = await Promise.all([
    prisma.stockMovement.findFirst({
      where: { unitId, ...HANDED_TO_CLIENT },
      orderBy: { createdAt: "desc" },
    }),
    prisma.deviceReplacement.findFirst({
      where: { oldUnitId: unitId, reversedAt: null },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    }),
  ]);
  const alreadyReplaced = Boolean(
    lastSwap && (!lastHandover || lastSwap.createdAt >= lastHandover.createdAt),
  );
  if (!lastHandover || !TIED_TO_CLIENT.includes(unit.status)) {
    return { handover: null, alreadyReplaced };
  }

  // If it went back into stock since, that sale no longer says who has it now.
  const backInStock = await prisma.stockMovement.findFirst({
    where: {
      unitId,
      createdAt: { gt: lastHandover.createdAt },
      ...BACK_IN_STOCK,
    },
    select: { id: true },
  });
  return { handover: backInStock ? null : lastHandover, alreadyReplaced };
}

/**
 * Everything SAMU knows about a device coming back from a client. Lookup and
 * swap both use this, so what the user is shown is what will happen.
 */
export async function inspectOldDevice(
  input: {
    type: Pick<StockItemType, "id" | "key">;
    serial: string;
    clientRef?: ClientRef;
  },
  actor: AuthUser,
) {
  const unit = await prisma.stockUnit.findUnique({
    where: { typeId_serial: { typeId: input.type.id, serial: input.serial } },
    include: { holder: { select: { id: true, name: true } } },
  });

  const [{ handover, alreadyReplaced }, openReturns, typedSerialLogId] =
    await Promise.all([
      unit
        ? readHandover(unit)
        : { handover: null, alreadyReplaced: false },
      unit ? findUnitsOnOpenReturn([unit.id]) : [],
      !unit && input.type.key === "router"
        ? findLogByTypedSerial(prisma, input.serial)
        : null,
    ]);

  const client = await resolveReplacementClient(prisma, {
    chosenRef: input.clientRef,
    handover,
    typedSerialLogId,
  });
  // The ledger keeps only a user id, and that account may since be deleted.
  const sellerId = handover?.fromHolderId ?? client.ownerUserId;
  const soldBy = sellerId
    ? await prisma.user.findUnique({
        where: { id: sellerId },
        select: { id: true, name: true, role: true, status: true },
      })
    : null;

  return {
    unit,
    plan: planOldDevice(unit, {
      actorId: actor.id,
      onOpenReturn: openReturns.length > 0,
      alreadyReplaced,
    }),
    client,
    soldBy,
    handover,
    foundInLog: Boolean(typedSerialLogId),
  };
}

/** Tell the user what SAMU knows about a serial and what a swap would do. */
export async function lookupReplacement(
  query: LookupReplacementQuery,
  actor: AuthUser,
  meta?: RequestMeta,
) {
  const type = await prisma.stockItemType.findUnique({
    where: { key: query.typeKey },
  });
  if (!type) throw errors.badRequest("Unknown device type");

  const found = await inspectOldDevice({ type, serial: query.serial }, actor);
  const device = {
    serial: query.serial,
    type: { key: type.key, label: type.label },
    source: found.unit
      ? ("stock" as const)
      : found.foundInLog
        ? ("activation_log" as const)
        : ("unknown" as const),
    status: found.unit?.status ?? null,
    holder: found.unit?.holder ?? null,
  };
  // Nothing about the client is needed when the swap cannot go ahead.
  if (found.plan.action === "blocked") {
    return { device, outcome: found.plan, client: null, needsClient: false };
  }

  const { client, soldBy } = found;
  const showContact = canSeeClientContact(actor, {
    soldByUserId: soldBy?.id ?? null,
  });
  if (client.clientName && !showContact) {
    await writeAuditLog({
      actorUserId: actor.id,
      action: "stock.replacement_lookup",
      objectType: "stock_unit",
      objectId: found.unit?.id ?? query.serial,
      summary: `${actor.name} looked up ${query.serial}, which belongs to a client served by ${soldBy?.name ?? "someone else"}.`,
      ip: meta?.ip,
      userAgent: meta?.userAgent,
    });
  }

  const currentSim = await findCurrentSimSerial(prisma, client);

  return {
    device,
    outcome: found.plan,
    client: client.clientName
      ? {
          name: client.clientName,
          phone:
            client.clientPhone && !showContact
              ? maskPhone(client.clientPhone)
              : client.clientPhone,
          phoneMasked: Boolean(client.clientPhone) && !showContact,
          currentSim: showContact ? currentSim : null,
          /** Known but hidden, or known and shown: no need to ask for it. */
          currentSimKnown: currentSim !== null,
          servedBy: soldBy ? { id: soldBy.id, name: soldBy.name } : null,
          since: found.handover?.createdAt.toISOString() ?? null,
        }
      : null,
    /** The user must enter a name and phone before the swap can be saved. */
    needsClient: !client.clientName || !client.clientPhone,
  };
}
