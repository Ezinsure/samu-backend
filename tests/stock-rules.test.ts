import { StockUnitStatus } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { normalizeSerial } from "../src/modules/stock/stock-serial.js";
import {
  RETURNABLE_STATUSES,
  SELLABLE_STATUSES,
  STOCK_STATUS_LABEL,
  STOCK_STATUS_ORDER,
} from "../src/modules/stock/stock-status.js";
import { assertDisposableDatabase } from "./integration/support/test-database.js";

describe("normalizeSerial", () => {
  it.each([
    ["HBB20931", "HBB20931"],
    ["  hbb20931 ", "HBB20931"],
    ["hbb 209\t31\n", "HBB20931"],
    ["hbb-20931", "HBB-20931"],
  ])("turns %j into %s", (raw, expected) => {
    expect(normalizeSerial(raw)).toBe(expected);
  });
});

describe("stock status rules", () => {
  it("never lets a faulty, sold or retired unit be sold", () => {
    const blocked: StockUnitStatus[] = [
      "damaged",
      "sold",
      "in_transit",
      "returned_to_supplier",
      "written_off",
    ];
    expect(SELLABLE_STATUSES.filter((s) => blocked.includes(s))).toEqual([]);
  });

  it("only lets units outside the warehouse be returned to it", () => {
    expect(RETURNABLE_STATUSES).not.toContain("in_warehouse");
  });

  it("shows every status in reports except the unused replaced_out", () => {
    const missing = Object.values(StockUnitStatus).filter(
      (s) => !STOCK_STATUS_ORDER.includes(s),
    );
    expect(missing).toEqual(["replaced_out"]);
    expect(Object.keys(STOCK_STATUS_LABEL).sort()).toEqual(
      Object.values(StockUnitStatus).sort(),
    );
  });
});

describe("integration database guard", () => {
  it("accepts a local test database", () => {
    expect(() =>
      assertDisposableDatabase("postgresql://u:p@localhost:54330/samu_test"),
    ).not.toThrow();
  });

  it.each([
    ["a hosted database", "postgresql://u:secret@ep-x.aws.neon.tech/samu_test"],
    ["the local development database", "postgresql://u:secret@localhost:5432/samu"],
  ])("refuses %s without leaking the password", (_name, url) => {
    let message = "";
    try {
      assertDisposableDatabase(url);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/^Refusing to run/);
    expect(message).not.toContain("secret");
  });
});
