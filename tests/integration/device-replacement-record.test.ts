import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import type { StockItemType } from "@prisma/client";
import { prisma } from "../../src/lib/prisma.js";
import { replaceUnit } from "../../src/modules/stock/stock-replacements.service.js";
import { consumeUnits } from "../../src/modules/stock/stock-sales.service.js";
import type { AuthUser } from "../../src/types/express.js";
import {
  createCoaClient,
  createRouterType,
  createSoldRouter,
  createUnit,
  createUser,
} from "./support/factories.js";

let router: StockItemType;
let seller: AuthUser;

beforeEach(async () => {
  router = await createRouterType();
  seller = await createUser();
});

const newRouter = (serial?: string) =>
  createUnit({ type: router, holder: seller, serial });

const findRecord = (id: string) =>
  prisma.deviceReplacement.findUniqueOrThrow({ where: { id } });

describe("replacement record", () => {
  it("captures both routers, the client and who was involved", async () => {
    const { unit: oldUnit, sale } = await createSoldRouter({
      type: router,
      seller,
    });
    const newUnit = await newRouter();

    const { replacementId } = await replaceUnit(
      { newUnitId: newUnit.id, oldUnitId: oldUnit.id, note: "No lights" },
      seller,
    );

    expect(await findRecord(replacementId)).toMatchObject({
      newUnitId: newUnit.id,
      oldUnitId: oldUnit.id,
      oldUnitPriorStatus: "sold",
      clientName: "Test Client",
      clientPhone: "0780000000",
      saleId: sale.id,
      performedByUserId: seller.id,
      issuedFromUserId: seller.id,
      soldByUserId: seller.id,
      note: "No lights",
      previousReplacementId: null,
      reversedAt: null,
    });
    // The original sale still describes what was actually sold.
    expect(
      await prisma.sale.findUniqueOrThrow({ where: { id: sale.id } }),
    ).toEqual(sale);
  });

  it("finds the client of a router logged through COA performance", async () => {
    const client = await createCoaClient(seller);
    const oldUnit = await newRouter();
    await prisma.$transaction((tx) =>
      consumeUnits(tx, {
        unitIds: [oldUnit.id],
        actor: seller,
        refType: "coa_evidence_client",
        refId: client.id,
      }),
    );

    const { replacementId } = await replaceUnit(
      { newUnitId: (await newRouter()).id, oldUnitId: oldUnit.id },
      seller,
    );

    expect(await findRecord(replacementId)).toMatchObject({
      evidenceClientId: client.id,
      saleId: null,
      clientName: client.fullName,
      clientPhone: client.phone,
    });
  });

  it("follows one client through several replacements", async () => {
    const { unit: first, sale } = await createSoldRouter({
      type: router,
      seller,
    });
    const second = await newRouter();
    const third = await newRouter();

    const one = await replaceUnit(
      { newUnitId: second.id, oldUnitId: first.id },
      seller,
    );
    const two = await replaceUnit(
      { newUnitId: third.id, oldUnitId: second.id },
      seller,
    );

    expect(await findRecord(two.replacementId)).toMatchObject({
      previousReplacementId: one.replacementId,
      saleId: sale.id,
      clientName: "Test Client",
    });
  });

  it("marks a router SAMU had never seen", async () => {
    const { replacementId } = await replaceUnit(
      { newUnitId: (await newRouter()).id, oldSerialManual: "OLD-1" },
      seller,
    );

    expect(await findRecord(replacementId)).toMatchObject({
      oldUnitPriorStatus: null,
      soldByUserId: null,
      clientName: null,
    });
  });

  it("rejects a client that does not exist and changes nothing", async () => {
    const newUnit = await newRouter();

    await expect(
      replaceUnit(
        {
          newUnitId: newUnit.id,
          oldSerialManual: "OLD-1",
          clientRefType: "sale",
          clientRefId: "missing",
        },
        seller,
      ),
    ).rejects.toThrow(/client was not found/);
    expect(await prisma.deviceReplacement.count()).toBe(0);
    expect(await prisma.stockUnit.count()).toBe(1);
  });

  it("survives deletion of the client's log", async () => {
    const client = await createCoaClient(seller);
    const { replacementId } = await replaceUnit(
      {
        newUnitId: (await newRouter()).id,
        oldSerialManual: "OLD-1",
        clientRefType: "coa_evidence_client",
        clientRefId: client.id,
      },
      seller,
    );

    await prisma.coaEvidenceClient.delete({ where: { id: client.id } });

    expect(await findRecord(replacementId)).toMatchObject({
      evidenceClientId: null,
      clientName: client.fullName,
    });
  });
});

describe("database rules", () => {
  it("refuses to replace a router with itself", async () => {
    const unit = await newRouter();
    await expect(
      prisma.deviceReplacement.create({
        data: {
          newUnitId: unit.id,
          oldUnitId: unit.id,
          performedByUserId: seller.id,
        },
      }),
    ).rejects.toThrow(/units_differ/);
  });

  it("refuses an undo that does not say who did it", async () => {
    const [a, b] = [await newRouter(), await newRouter()];
    await expect(
      prisma.deviceReplacement.create({
        data: {
          newUnitId: a.id,
          oldUnitId: b.id,
          performedByUserId: seller.id,
          reversedAt: new Date(),
        },
      }),
    ).rejects.toThrow(/reversal_complete/);
  });

  it("accepts a request key once per user", async () => {
    const colleague = await createUser();
    const [a, b] = [await newRouter(), await newRouter()];
    const create = (user: AuthUser) =>
      prisma.deviceReplacement.create({
        data: {
          newUnitId: a.id,
          oldUnitId: b.id,
          performedByUserId: user.id,
          idempotencyKey: "same-key",
        },
      });

    await create(seller);
    await expect(create(seller)).rejects.toThrow(/Unique constraint/);
    await expect(create(colleague)).resolves.toBeDefined();
  });
});

describe("copying in replacements made before this table existed", () => {
  const backfillSql = readFileSync(
    "prisma/migrations/20261229170100_device_replacements_backfill/migration.sql",
    "utf8",
  );
  const runBackfill = () => prisma.$executeRawUnsafe(backfillSql);

  /** Without the links that only exist because the new code wrote them. */
  async function snapshot() {
    const rows = await prisma.deviceReplacement.findMany({
      include: { previousReplacement: { select: { newUnitId: true } } },
    });
    return rows
      .map(({ id, previousReplacementId, createdAt, updatedAt, ...row }) => ({
        ...row,
        // For a device SAMU had never seen, only the new code can name who
        // served the client: it reads their log, which old swaps did not do.
        soldByUserId: row.oldUnitPriorStatus ? row.soldByUserId : null,
      }))
      .sort((a, b) => a.newUnitId.localeCompare(b.newUnitId));
  }

  it("rebuilds exactly what the new code would have recorded", async () => {
    // A chain of two swaps, a COA client, a pre-system router, and an admin
    // issuing from someone else's stock: every kind of legacy swap.
    const { unit: first } = await createSoldRouter({ type: router, seller });
    const second = await newRouter();
    await replaceUnit({ newUnitId: second.id, oldUnitId: first.id }, seller);
    await replaceUnit(
      {
        newUnitId: (await newRouter()).id,
        oldUnitId: second.id,
        note: "Failed again",
      },
      seller,
    );
    const client = await createCoaClient(seller);
    await replaceUnit(
      {
        newUnitId: (await newRouter()).id,
        oldSerialManual: "OLD-1",
        clientRefType: "coa_evidence_client",
        clientRefId: client.id,
      },
      seller,
    );
    await replaceUnit(
      { newUnitId: (await newRouter()).id, oldSerialManual: "OLD-2" },
      await createUser("ADMIN"),
    );

    const recorded = await snapshot();
    expect(recorded).toHaveLength(4);
    await prisma.deviceReplacement.deleteMany();

    expect(await runBackfill()).toBe(4);
    expect(await snapshot()).toEqual(recorded);

    // Running it twice must not duplicate anything.
    expect(await runBackfill()).toBe(0);
  });

  it("changes no stock, and ignores ordinary sales", async () => {
    await createSoldRouter({ type: router, seller });
    const before = await prisma.stockUnit.findMany();

    expect(await runBackfill()).toBe(0);
    expect(await prisma.stockUnit.findMany()).toEqual(before);
  });

  it("copes with a client record that has since been deleted", async () => {
    const { unit: oldUnit, sale } = await createSoldRouter({
      type: router,
      seller,
    });
    await replaceUnit(
      { newUnitId: (await newRouter()).id, oldUnitId: oldUnit.id },
      seller,
    );
    await prisma.deviceReplacement.deleteMany();
    await prisma.sale.delete({ where: { id: sale.id } });

    expect(await runBackfill()).toBe(1);
    expect(await prisma.deviceReplacement.findFirstOrThrow()).toMatchObject({
      saleId: null,
      clientName: null,
      oldUnitPriorStatus: "sold",
    });
  });
});
