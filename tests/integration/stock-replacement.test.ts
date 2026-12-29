import { beforeEach, describe, expect, it } from "vitest";
import type { StockItemType } from "@prisma/client";
import { prisma } from "../../src/lib/prisma.js";
import { debitBalance } from "../../src/modules/stock/stock-balance.service.js";
import { lookupReplacement } from "../../src/modules/stock/stock-replacement-lookup.js";
import {
  createReplacement,
  replaceUnit,
} from "../../src/modules/stock/stock-replacements.service.js";
import {
  consumeUnits,
  customerReturnUnit,
} from "../../src/modules/stock/stock-sales.service.js";
import type { AuthUser } from "../../src/types/express.js";
import {
  createCoaClient,
  createRouterType,
  createSimStock,
  createSoldRouter,
  createUnit,
  createUser,
  findUnit,
} from "./support/factories.js";

let router: StockItemType;
let seller: AuthUser;
let colleague: AuthUser;

beforeEach(async () => {
  router = await createRouterType();
  seller = await createUser();
  colleague = await createUser("COMMUNITY_OPPORTUNITY_ASSOCIATE");
});

const CLIENT = { name: "Aline Uwase", phone: "0781234412" };

const inStockOf = (holder: AuthUser) => createUnit({ type: router, holder });

/** A swap by `actor`, from their own stock unless `newUnitId` is given. */
async function swap(
  actor: AuthUser,
  oldSerial: string,
  extra: Partial<Parameters<typeof createReplacement>[0]> = {},
  idempotencyKey?: string,
) {
  const newUnitId = extra.newUnitId ?? (await inStockOf(actor)).id;
  return createReplacement(
    { oldSerial, reason: "no_power", ...extra, newUnitId },
    actor,
    { idempotencyKey },
  );
}

const lookup = (serial: string, actor: AuthUser) =>
  lookupReplacement({ serial, typeKey: "router" }, actor);

const movementsOf = async (unitId: string) =>
  (
    await prisma.stockMovement.findMany({
      where: { unitId },
      orderBy: { createdAt: "asc" },
    })
  ).map((m) => m.type);

const notifiedUsers = async () =>
  (await prisma.notification.findMany({ select: { userId: true } })).map(
    (n) => n.userId,
  );

describe("selling a unit", () => {
  it("lets only one of two simultaneous sales win", async () => {
    const unit = await inStockOf(seller);
    const sell = (refId: string) =>
      prisma.$transaction((tx) =>
        consumeUnits(tx, {
          unitIds: [unit.id],
          actor: seller,
          refType: "sale",
          refId,
        }),
      );

    const results = await Promise.allSettled([sell("sale_a"), sell("sale_b")]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await movementsOf(unit.id)).toEqual(["sale"]);
  });

  it("never takes more SIMs than there are", async () => {
    const sim = await createSimStock(seller, 1);
    const take = () =>
      debitBalance(prisma, {
        typeId: sim.id,
        holderUserId: seller.id,
        quantity: 1,
        kind: "adjust",
        actorUserId: seller.id,
      });

    const results = await Promise.allSettled([take(), take(), take()]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await prisma.stockBalance.findFirstOrThrow()).toMatchObject({
      quantity: 0,
    });
  });
});

describe("customer return", () => {
  it("brings the unit back to its seller and marks the sale", async () => {
    const { unit, sale } = await createSoldRouter({ type: router, seller });

    await customerReturnUnit({ unitId: unit.id, reasonCode: "faulty" }, seller);

    expect(await findUnit(unit.id)).toMatchObject({
      status: "returned_by_customer",
      holderUserId: seller.id,
    });
    const updated = await prisma.sale.findUniqueOrThrow({
      where: { id: sale.id },
    });
    expect(updated.customerReturnedAt).toBeInstanceOf(Date);
    expect(updated.customerReturnReason).toBe("faulty");
  });
});

describe("replacing a router", () => {
  it("lets a COA replace a router sold by someone else", async () => {
    const { unit: old, sale } = await createSoldRouter({ type: router, seller });
    const fresh = await inStockOf(colleague);

    const { replacement } = await swap(colleague, old.serial, {
      newUnitId: fresh.id,
    });

    expect(await findUnit(fresh.id)).toMatchObject({
      status: "sold",
      holderUserId: null,
      replacementId: replacement.id,
    });
    // Faulty at once, and with the person who collected it.
    expect(await findUnit(old.id)).toMatchObject({
      status: "damaged",
      holderUserId: colleague.id,
      replacementId: replacement.id,
    });
    expect(await movementsOf(old.id)).toEqual([
      "sale",
      "customer_return",
      "replacement",
    ]);
    expect(
      await prisma.deviceReplacement.findUniqueOrThrow({
        where: { id: replacement.id },
      }),
    ).toMatchObject({
      saleId: sale.id,
      clientName: sale.customerName,
      soldByUserId: seller.id,
      performedByUserId: colleague.id,
      reason: "no_power",
    });
    expect(await notifiedUsers()).toEqual([seller.id]);
  });

  it("records no sale and leaves the original one untouched", async () => {
    const { unit: old, sale } = await createSoldRouter({ type: router, seller });
    const { replacement } = await swap(colleague, old.serial);

    expect(await prisma.sale.findMany()).toEqual([sale]);
    expect(await movementsOf(replacement.newUnit.id)).toEqual(["replacement"]);
  });

  it("never lets the faulty router be sold again", async () => {
    const { unit: old } = await createSoldRouter({ type: router, seller });
    await swap(seller, old.serial);

    await expect(
      prisma.$transaction((tx) =>
        consumeUnits(tx, {
          unitIds: [old.id],
          actor: seller,
          refType: "sale",
          refId: "sale_x",
        }),
      ),
    ).rejects.toThrow(/not available/);
  });

  it("records a router SAMU has never seen, with its client", async () => {
    await expect(swap(seller, "OLD123")).rejects.toThrow(/name and phone/);

    const { replacement } = await swap(seller, "OLD123", { client: CLIENT });

    expect(replacement).toMatchObject({
      oldUnit: { serial: "OLD123", status: "damaged", wasUnknown: true },
      client: { name: CLIENT.name, phone: CLIENT.phone, phoneMasked: false },
    });
    // It never enters stock as something that can be handed out.
    expect(await movementsOf(replacement.oldUnit.id)).toEqual([
      "customer_return",
      "replacement",
    ]);
  });

  it("finds the client of a serial typed into an earlier activation", async () => {
    const client = await createCoaClient(seller, {
      data: { routerSerial: " old 123" },
    });

    const found = await lookup("OLD123", seller);
    expect(found).toMatchObject({
      device: { source: "activation_log", status: null },
      outcome: { action: "create" },
      client: { name: client.fullName },
      needsClient: false,
    });

    const { replacement } = await swap(seller, "OLD123");
    expect(
      await prisma.deviceReplacement.findUniqueOrThrow({
        where: { id: replacement.id },
      }),
    ).toMatchObject({ evidenceClientId: client.id, soldByUserId: seller.id });
  });

  it("corrects stock when the router was recorded with a colleague", async () => {
    const admin = await createUser("ADMIN");
    const old = await inStockOf(seller);

    await expect(
      swap(colleague, old.serial, { client: CLIENT }),
    ).rejects.toThrow(/Explain/);
    await swap(colleague, old.serial, {
      client: CLIENT,
      note: "Client showed the receipt",
    });

    expect(await findUnit(old.id)).toMatchObject({
      status: "damaged",
      holderUserId: colleague.id,
    });
    expect(await movementsOf(old.id)).toEqual([
      "adjust",
      "customer_return",
      "replacement",
    ]);
    expect((await notifiedUsers()).sort()).toEqual([admin.id, seller.id].sort());
  });

  it("links a router already in the faulty queue without moving it", async () => {
    const old = await createUnit({ type: router, status: "damaged" });

    await swap(seller, old.serial, { client: CLIENT });

    expect(await findUnit(old.id)).toMatchObject({
      status: "damaged",
      holderUserId: null,
    });
  });

  it("replaces a router the client had already returned", async () => {
    const { unit: old, sale } = await createSoldRouter({ type: router, seller });
    await customerReturnUnit({ unitId: old.id, reasonCode: "faulty" }, seller);

    const { replacement } = await swap(seller, old.serial);

    expect(replacement.client.name).toBe(sale.customerName);
    expect(await movementsOf(old.id)).toEqual([
      "sale",
      "customer_return",
      "replacement",
    ]);
  });

  it("does not exchange one faulty router twice", async () => {
    const { unit: old } = await createSoldRouter({ type: router, seller });
    await swap(seller, old.serial);

    await expect(swap(seller, old.serial)).rejects.toThrow(
      /already received a replacement/,
    );
    await expect(swap(colleague, old.serial)).rejects.toThrow(
      /already received a replacement/,
    );
  });

  it("does not guess the client of a router that went back into stock", async () => {
    const { unit } = await createSoldRouter({ type: router, seller });
    await prisma.stockUnit.update({
      where: { id: unit.id },
      data: { status: "in_warehouse" },
    });

    expect(await lookup(unit.serial, seller)).toMatchObject({
      client: null,
      needsClient: true,
      outcome: { needsExplanation: true },
    });
  });

  it("refuses a router from someone else's stock, except for an admin", async () => {
    const { unit: old } = await createSoldRouter({ type: router, seller });
    const fresh = await inStockOf(seller);
    const attempt = (actor: AuthUser) =>
      swap(actor, old.serial, { newUnitId: fresh.id });

    await expect(attempt(colleague)).rejects.toThrow(/not in your stock/);
    await attempt(await createUser("ADMIN"));

    // The faulty router stays with the person whose stock was used.
    expect((await findUnit(old.id)).holderUserId).toBe(seller.id);
  });

  it("refuses to replace a router with itself", async () => {
    const unit = await inStockOf(seller);
    await expect(
      swap(seller, unit.serial, { newUnitId: unit.id, client: CLIENT }),
    ).rejects.toThrow(/are the same/);
  });

  it("follows the same rules through the old endpoint", async () => {
    const { unit: old } = await createSoldRouter({ type: router, seller });
    const result = await replaceUnit(
      { newUnitId: (await inStockOf(colleague)).id, oldUnitId: old.id },
      colleague,
    );
    expect(result.oldUnit).toMatchObject({ id: old.id, status: "damaged" });
  });
});

describe("two requests at once", () => {
  it("never hands one new router to two clients", async () => {
    const fresh = await inStockOf(seller);
    const attempt = (serial: string) =>
      swap(seller, serial, { newUnitId: fresh.id, client: CLIENT });

    const results = await Promise.allSettled([
      attempt("OLD-A"),
      attempt("OLD-B"),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    // Only the winner's old router was recorded, next to the new one.
    expect(await prisma.stockUnit.count()).toBe(2);
  });

  it.each(["a sold router", "an unknown router"])(
    "never replaces %s twice",
    async (kind) => {
      const serial =
        kind === "a sold router"
          ? (await createSoldRouter({ type: router, seller })).unit.serial
          : "OLD123";

      const results = await Promise.allSettled([
        swap(seller, serial, { client: CLIENT }),
        swap(colleague, serial, { client: CLIENT }),
      ]);

      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const failed = results.find((r) => r.status === "rejected");
      expect(failed?.reason).toMatchObject({ statusCode: 409 });
      expect(await prisma.deviceReplacement.count()).toBe(1);
    },
  );

  it("treats a repeated request as the same swap", async () => {
    const { unit: old } = await createSoldRouter({ type: router, seller });
    const fresh = await inStockOf(seller);
    const send = () =>
      swap(seller, old.serial, { newUnitId: fresh.id }, "request-1");

    const [first, second] = await Promise.all([send(), send()]);
    const third = await send();

    expect(second.replacement).toEqual(first.replacement);
    expect(third).toEqual({ replacement: first.replacement, repeated: true });
    expect(await prisma.deviceReplacement.count()).toBe(1);

    await expect(
      swap(seller, "OTHER-1", { client: CLIENT }, "request-1"),
    ).rejects.toThrow(/already used/);
  });
});

describe("changing the SIM", () => {
  it("leaves the SIM alone unless asked", async () => {
    await createSimStock(seller, 5);
    const { unit: old } = await createSoldRouter({ type: router, seller });

    const { replacement } = await swap(seller, old.serial);

    expect(replacement.sim).toBeNull();
    expect(await prisma.stockBalance.findFirstOrThrow()).toMatchObject({
      quantity: 5,
    });
  });

  it("issues the new SIM as a replacement and retires the old one", async () => {
    const simType = await createSimStock(seller, 5);
    const oldSim = await createUnit({
      type: simType,
      serial: "SIM-OLD",
      status: "sold",
    });
    const { unit: old, sale } = await createSoldRouter({ type: router, seller });
    await prisma.sale.update({
      where: { id: sale.id },
      data: { simStockUnitId: oldSim.id },
    });

    const first = await swap(seller, old.serial, {
      sim: { newSerial: "SIM-NEW" },
    });

    expect(first.replacement.sim).toEqual({
      newSerial: "SIM-NEW",
      oldSerial: "SIM-OLD",
    });
    expect(await findUnit(oldSim.id)).toMatchObject({ status: "replaced_out" });
    const newSim = await prisma.stockUnit.findFirstOrThrow({
      where: { serial: "SIM-NEW" },
    });
    expect(newSim.status).toBe("sold");
    expect(await movementsOf(newSim.id)).toEqual(["replacement"]);
    expect(await prisma.stockBalance.findFirstOrThrow()).toMatchObject({
      quantity: 4,
    });
    expect(await prisma.stockBalanceMovement.findFirstOrThrow()).toMatchObject({
      kind: "adjust",
      unitId: newSim.id,
      serialBound: "SIM-NEW",
    });

    // The next swap knows the client's SIM from the previous one.
    const next = await lookup(first.replacement.newUnit.serial, seller);
    expect(next.client).toMatchObject({ currentSim: "SIM-NEW" });
  });

  it("saves nothing at all when the SIM cannot be issued", async () => {
    const simType = await createSimStock(seller, 5);
    await createUnit({ type: simType, serial: "SIM-USED", status: "sold" });
    const { unit: old } = await createSoldRouter({ type: router, seller });
    const fresh = await inStockOf(seller);

    // Found only after both routers were updated, so this proves the rollback.
    await expect(
      swap(seller, old.serial, {
        newUnitId: fresh.id,
        sim: { newSerial: "SIM-USED" },
      }),
    ).rejects.toThrow(/already in stock/);

    expect(await findUnit(fresh.id)).toMatchObject({
      status: "with_holder",
      holderUserId: seller.id,
      replacementId: null,
    });
    expect((await findUnit(old.id)).status).toBe("sold");
    expect(await movementsOf(fresh.id)).toEqual([]);
    expect(await prisma.deviceReplacement.count()).toBe(0);
    expect(await prisma.notification.count()).toBe(0);
  });

  it("needs a SIM in the same person's stock", async () => {
    await createSimStock(colleague, 5);
    await expect(
      swap(seller, "OLD123", { client: CLIENT, sim: { newSerial: "SIM-NEW" } }),
    ).rejects.toThrow(/no SIM cards left/);
  });
});

describe("looking up a client's router", () => {
  it("hides contact details from other staff and logs the lookup", async () => {
    const { unit, sale } = await createSoldRouter({ type: router, seller });

    expect((await lookup(unit.serial, seller)).client).toMatchObject({
      name: sale.customerName,
      phone: "0780000000",
      phoneMasked: false,
    });
    expect(await prisma.auditLog.count()).toBe(0);

    expect((await lookup(unit.serial, colleague)).client).toMatchObject({
      name: sale.customerName,
      phone: "078****000",
      phoneMasked: true,
      currentSim: null,
      servedBy: { id: seller.id },
    });
    expect(await prisma.auditLog.findFirstOrThrow()).toMatchObject({
      actorUserId: colleague.id,
      action: "stock.replacement_lookup",
    });
  });

  it("changes nothing", async () => {
    const { unit } = await createSoldRouter({ type: router, seller });
    const before = await prisma.stockUnit.findMany();
    await lookup(unit.serial, colleague);
    expect(await prisma.stockUnit.findMany()).toEqual(before);
    expect(await prisma.deviceReplacement.count()).toBe(0);
  });

  it("reveals no client when the swap is blocked", async () => {
    const { unit } = await createSoldRouter({ type: router, seller });
    await swap(seller, unit.serial);
    expect(await lookup(unit.serial, colleague)).toMatchObject({
      outcome: { action: "blocked" },
      client: null,
    });
  });
});

// Known gaps, to be closed by the phase named in each line.
it.todo("phase 4: a replacement router can itself be returned");
it.todo("phase 4: a faulty router can be sent back to the office");
