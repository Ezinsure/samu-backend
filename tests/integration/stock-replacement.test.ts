import { beforeEach, describe, expect, it } from "vitest";
import type { StockItemType } from "@prisma/client";
import { prisma } from "../../src/lib/prisma.js";
import {
  consumeUnits,
  customerReturnUnit,
  replaceUnit,
} from "../../src/modules/stock/stock-sales.service.js";
import type { AuthUser } from "../../src/types/express.js";
import {
  createRouterType,
  createSoldRouter,
  createUnit,
  createUser,
  findUnit,
} from "./support/factories.js";

/**
 * Pins down how sales and replacements behave today, so later phases of the
 * router replacement work cannot change stock handling by accident.
 */

let router: StockItemType;
let seller: AuthUser;

beforeEach(async () => {
  router = await createRouterType();
  seller = await createUser();
});

describe("selling a unit", () => {
  it("lets only one of two simultaneous sales win", async () => {
    const unit = await createUnit({ type: router, holder: seller });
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
    expect(
      await prisma.stockMovement.count({
        where: { unitId: unit.id, type: "sale" },
      }),
    ).toBe(1);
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
  it("swaps the units, links them, and records no new sale", async () => {
    const { unit: oldUnit } = await createSoldRouter({ type: router, seller });
    const newUnit = await createUnit({ type: router, holder: seller });

    const result = await replaceUnit(
      { newUnitId: newUnit.id, oldUnitId: oldUnit.id },
      seller,
    );

    expect(await findUnit(newUnit.id)).toMatchObject({
      status: "sold",
      holderUserId: null,
      replacementId: result.replacementId,
    });
    expect(await findUnit(oldUnit.id)).toMatchObject({
      status: "returned_by_customer",
      holderUserId: seller.id,
      replacementId: result.replacementId,
    });
    expect(await prisma.sale.count()).toBe(1);
    expect(
      await prisma.stockMovement.count({
        where: { unitId: newUnit.id, type: "sale" },
      }),
    ).toBe(0);
  });

  it("creates a clean record for a serial SAMU has never seen", async () => {
    const newUnit = await createUnit({ type: router, holder: seller });

    const result = await replaceUnit(
      { newUnitId: newUnit.id, oldSerialManual: " old 123 " },
      seller,
    );

    expect(await findUnit(result.oldUnit.id)).toMatchObject({
      serial: "OLD123",
      typeId: router.id,
      status: "returned_by_customer",
      holderUserId: seller.id,
    });
  });

  it("changes nothing when the swap fails part-way", async () => {
    await createSoldRouter({ type: router, seller, serial: "OLD123" });
    const newUnit = await createUnit({ type: router, holder: seller });

    // The clash is found after the new unit was already updated in the
    // transaction, so this proves that update is rolled back.
    await expect(
      replaceUnit({ newUnitId: newUnit.id, oldSerialManual: "old123" }, seller),
    ).rejects.toThrow(/already exists/);

    expect(await findUnit(newUnit.id)).toMatchObject({
      status: "with_holder",
      holderUserId: seller.id,
      replacementId: null,
    });
    expect(
      await prisma.stockMovement.count({ where: { unitId: newUnit.id } }),
    ).toBe(0);
  });

  it("never hands one new router to two clients", async () => {
    const newUnit = await createUnit({ type: router, holder: seller });

    const results = await Promise.allSettled([
      replaceUnit({ newUnitId: newUnit.id, oldSerialManual: "OLD-A" }, seller),
      replaceUnit({ newUnitId: newUnit.id, oldSerialManual: "OLD-B" }, seller),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    // Only the winner's old router was recorded, next to the new one.
    expect(await prisma.stockUnit.count()).toBe(2);
  });

  it("refuses a new router from someone else's stock", async () => {
    const colleague = await createUser();
    const newUnit = await createUnit({ type: router, holder: colleague });

    await expect(
      replaceUnit({ newUnitId: newUnit.id, oldSerialManual: "OLD-A" }, seller),
    ).rejects.toThrow(/not in your stock/);
  });

  // Known gaps, to be closed by the phase named in each line.
  it.todo("phase 3: a TC or COA can replace a router sold by someone else");
  it.todo("phase 3: typing an existing serial moves that unit to faulty");
  it.todo("phase 3: a replaced router cannot be sold again");
  it.todo("phase 3: a repeated request does not create a second swap");
  it.todo("phase 3: the SIM changes only when the client asks for it");
  it.todo("phase 4: a replacement router can itself be returned");
});
