import type { StockUnitStatus } from "@prisma/client";
import { describe, expect, it } from "vitest";
import {
  canSeeClientContact,
  maskPhone,
  planOldDevice,
} from "../src/modules/stock/stock-replacement-policy.js";

const ME = "me";
const COLLEAGUE = "colleague";

const plan = (
  status: StockUnitStatus,
  holderUserId: string | null = null,
  context: { onOpenReturn?: boolean; alreadyReplaced?: boolean } = {},
) =>
  planOldDevice(
    { status, holderUserId },
    { actorId: ME, onOpenReturn: false, alreadyReplaced: false, ...context },
  );

describe("what a swap does to the old device", () => {
  it.each([
    ["sold", null, "collect", false, false],
    ["with_holder", ME, "collect", true, false],
    ["with_holder", COLLEAGUE, "collect", true, true],
    ["in_warehouse", null, "collect", true, true],
    ["returned_by_customer", ME, "collect", false, false],
    ["returned_by_customer", COLLEAGUE, "collect", true, true],
    ["damaged", ME, "link", false, false],
    ["damaged", null, "link", false, false],
    ["damaged", COLLEAGUE, "link", true, true],
  ] as const)(
    "%s, held by %s: %s",
    (status, holder, action, needsExplanation, recordsWereWrong) => {
      expect(plan(status, holder)).toEqual({
        action,
        needsExplanation,
        recordsWereWrong,
      });
    },
  );

  it("creates a device SAMU has never seen", () => {
    const outcome = planOldDevice(null, {
      actorId: ME,
      onOpenReturn: false,
      alreadyReplaced: false,
    });
    expect(outcome).toMatchObject({ action: "create" });
  });

  it.each([
    "in_transit",
    "returned_to_supplier",
    "written_off",
    "replaced_out",
  ] as const)("blocks a device that is %s", (status) => {
    expect(plan(status)).toMatchObject({ action: "blocked" });
  });

  it("blocks a device on an open return", () => {
    expect(plan("with_holder", ME, { onOpenReturn: true })).toMatchObject({
      action: "blocked",
    });
  });

  it("does not exchange the same faulty device twice", () => {
    for (const status of ["damaged", "returned_by_customer"] as const) {
      expect(plan(status, ME, { alreadyReplaced: true })).toMatchObject({
        action: "blocked",
      });
    }
  });
});

describe("client contact details", () => {
  it("are visible to head office and the person serving the client", () => {
    const swap = { soldByUserId: "seller", performedByUserId: ME };
    const tc = (id: string) =>
      ({ id, role: "TERRITORY_COORDINATOR" }) as const;

    expect(canSeeClientContact({ id: "a", role: "ADMIN" }, swap)).toBe(true);
    expect(canSeeClientContact(tc("seller"), swap)).toBe(true);
    expect(canSeeClientContact(tc(ME), swap)).toBe(false);
    // No known seller: the performer typed the details in themselves.
    expect(
      canSeeClientContact(tc(ME), { ...swap, soldByUserId: null }),
    ).toBe(true);
    expect(canSeeClientContact(tc(ME), { soldByUserId: null })).toBe(false);
  });

  it("are masked for everyone else", () => {
    expect(maskPhone("0781234412")).toBe("078****412");
    expect(maskPhone("12345")).toBe("****");
  });
});
