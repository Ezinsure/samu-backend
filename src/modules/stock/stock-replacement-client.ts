import type { Prisma, StockMovement } from "@prisma/client";
import { errors } from "../../lib/errors.js";
import type { prisma } from "../../lib/prisma.js";

type Db = Prisma.TransactionClient | typeof prisma;

export type ClientRef = {
  type: "sale" | "coa_evidence_client";
  id: string;
};

/** Who a replaced device belongs to, and how they are linked to SAMU. */
export type ReplacementClient = {
  clientName: string | null;
  clientPhone: string | null;
  saleId: string | null;
  evidenceClientId: string | null;
  previousReplacementId: string | null;
  /** Staff member who recorded the original sale or activation. */
  ownerUserId: string | null;
};

const UNKNOWN_CLIENT: ReplacementClient = {
  clientName: null,
  clientPhone: null,
  saleId: null,
  evidenceClientId: null,
  previousReplacementId: null,
  ownerUserId: null,
};

/** Guards against a corrupted chain; real clients have a handful of swaps. */
const MAX_CHAIN_LENGTH = 25;

/**
 * Find the client behind a sale or a COA log. One activation can have both, so
 * both links are filled whenever they exist.
 */
async function findClientByRef(db: Db, ref: ClientRef) {
  const sale = await db.sale.findFirst({
    where:
      ref.type === "sale" ? { id: ref.id } : { evidenceClientId: ref.id },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      tcUserId: true,
      customerName: true,
      customerPhone: true,
      evidenceClientId: true,
    },
  });
  const evidenceId =
    ref.type === "coa_evidence_client" ? ref.id : sale?.evidenceClientId;
  // Not a foreign key on `Sale`, so the row may be gone.
  const evidence = evidenceId
    ? await db.coaEvidenceClient.findUnique({
        where: { id: evidenceId },
        select: {
          id: true,
          fullName: true,
          phone: true,
          entry: { select: { coaUserId: true } },
        },
      })
    : null;
  if (!sale && !evidence) return null;

  return {
    clientName: sale?.customerName ?? evidence?.fullName ?? null,
    clientPhone: sale?.customerPhone ?? evidence?.phone ?? null,
    saleId: sale?.id ?? null,
    evidenceClientId: evidence?.id ?? null,
    ownerUserId: sale?.tcUserId ?? evidence?.entry.coaUserId ?? null,
  };
}

/**
 * Activations logged with a hand-typed router serial never created a stock
 * unit, so the serial exists only inside the log. The expression must stay
 * identical to the index `coa_evidence_clients_router_serial_idx`.
 */
export async function findLogByTypedSerial(
  db: Db,
  serial: string,
): Promise<string | null> {
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "coa_evidence_clients"
    WHERE UPPER(REGEXP_REPLACE("data"->>'routerSerial', '\\s', '', 'g')) = ${serial}
    ORDER BY "created_at" DESC
    LIMIT 1
  `;
  return rows[0]?.id ?? null;
}

/**
 * Work out who the replaced device belongs to, from the strongest evidence to
 * the weakest: the client the user picked, the previous swap, the sale in the
 * ledger, then an activation where the serial was typed by hand.
 *
 * `handover` is the movement that gave the client the old device. When that
 * was itself a swap, the new record links back to it, so a client's devices
 * can be followed one after another.
 */
export async function resolveReplacementClient(
  db: Db,
  input: {
    chosenRef?: ClientRef;
    handover: StockMovement | null;
    typedSerialLogId?: string | null;
  },
): Promise<ReplacementClient> {
  const { chosenRef, handover, typedSerialLogId } = input;

  const previous =
    handover?.type === "replacement"
      ? await db.deviceReplacement.findFirst({
          where: { newUnitId: handover.unitId, reversedAt: null },
          orderBy: { createdAt: "desc" },
        })
      : null;
  const previousReplacementId = previous?.id ?? null;

  if (chosenRef) {
    const client = await findClientByRef(db, chosenRef);
    if (!client) throw errors.badRequest("The selected client was not found");
    return { ...client, previousReplacementId };
  }

  if (previous) {
    return {
      clientName: previous.clientName,
      clientPhone: previous.clientPhone,
      saleId: previous.saleId,
      evidenceClientId: previous.evidenceClientId,
      previousReplacementId,
      ownerUserId: previous.performedByUserId,
    };
  }

  const refs: ClientRef[] = [];
  if (
    handover?.refId &&
    (handover.refType === "sale" || handover.refType === "coa_evidence_client")
  ) {
    refs.push({ type: handover.refType, id: handover.refId });
  }
  if (typedSerialLogId) {
    refs.push({ type: "coa_evidence_client", id: typedSerialLogId });
  }
  for (const ref of refs) {
    const client = await findClientByRef(db, ref);
    if (client) return { ...client, previousReplacementId };
  }
  return UNKNOWN_CLIENT;
}

/** The SIM the client uses today: from their latest SIM change, or the sale. */
export async function findCurrentSimSerial(
  db: Db,
  client: ReplacementClient,
): Promise<string | null> {
  let swapId = client.previousReplacementId;
  for (let i = 0; swapId && i < MAX_CHAIN_LENGTH; i += 1) {
    const swap: {
      previousReplacementId: string | null;
      newSimUnit: { serial: string } | null;
    } | null = await db.deviceReplacement.findUnique({
      where: { id: swapId },
      select: {
        previousReplacementId: true,
        newSimUnit: { select: { serial: true } },
      },
    });
    if (swap?.newSimUnit) return swap.newSimUnit.serial;
    swapId = swap?.previousReplacementId ?? null;
  }

  if (client.evidenceClientId) {
    const evidence = await db.coaEvidenceClient.findUnique({
      where: { id: client.evidenceClientId },
      select: { simNumber: true },
    });
    if (evidence?.simNumber) return evidence.simNumber;
  }
  if (client.saleId) {
    const sale = await db.sale.findUnique({
      where: { id: client.saleId },
      select: { simStockUnitId: true },
    });
    if (sale?.simStockUnitId) {
      const sim = await db.stockUnit.findUnique({
        where: { id: sale.simStockUnitId },
        select: { serial: true },
      });
      return sim?.serial ?? null;
    }
  }
  return null;
}
