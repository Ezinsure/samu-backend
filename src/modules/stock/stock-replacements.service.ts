import type { Prisma, StockMovement } from "@prisma/client";
import { errors } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";

type Db = Prisma.TransactionClient | typeof prisma;

export type ClientRef = {
  type: "sale" | "coa_evidence_client";
  id: string;
};

/** The client side of a `DeviceReplacement` row. */
export type ReplacementClient = {
  clientName: string | null;
  clientPhone: string | null;
  saleId: string | null;
  evidenceClientId: string | null;
  previousReplacementId: string | null;
};

const UNKNOWN_CLIENT: ReplacementClient = {
  clientName: null,
  clientPhone: null,
  saleId: null,
  evidenceClientId: null,
  previousReplacementId: null,
};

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
        select: { id: true, fullName: true, phone: true },
      })
    : null;
  if (!sale && !evidence) return null;

  return {
    clientName: sale?.customerName ?? evidence?.fullName ?? null,
    clientPhone: sale?.customerPhone ?? evidence?.phone ?? null,
    saleId: sale?.id ?? null,
    evidenceClientId: evidence?.id ?? null,
  };
}

/**
 * Work out who the replaced device belongs to.
 *
 * `handover` is the ledger movement that gave the client the old device: a sale
 * or an earlier replacement. When it was a replacement, the new record links
 * back to it, so a client's devices can be followed one after another.
 */
export async function resolveReplacementClient(
  db: Db,
  input: { chosenRef?: ClientRef; handover: StockMovement | null },
): Promise<ReplacementClient> {
  const { chosenRef, handover } = input;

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

  if (
    handover?.refId &&
    (handover.refType === "sale" || handover.refType === "coa_evidence_client")
  ) {
    const client = await findClientByRef(db, {
      type: handover.refType,
      id: handover.refId,
    });
    if (client) return { ...client, previousReplacementId };
  }

  // The original sale or log was deleted, or never existed (pre-system device).
  if (previous) {
    return {
      clientName: previous.clientName,
      clientPhone: previous.clientPhone,
      saleId: previous.saleId,
      evidenceClientId: previous.evidenceClientId,
      previousReplacementId,
    };
  }
  return UNKNOWN_CLIENT;
}
