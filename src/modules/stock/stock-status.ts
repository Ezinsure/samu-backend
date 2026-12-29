import type { StockUnitStatus } from "@prisma/client";

/**
 * Single source of truth for what a stock unit's status allows.
 *
 * Services should use these groups instead of listing statuses inline, so a
 * rule change (e.g. which units can be sold) happens in exactly one place.
 */

/** In a field holder's hands and free to be sold or logged against a client. */
export const SELLABLE_STATUSES: StockUnitStatus[] = [
  "with_holder",
  "returned_by_customer",
];

/** A holder can send these back to the office. */
export const RETURNABLE_STATUSES: StockUnitStatus[] = [
  "with_holder",
  "returned_by_customer",
];

/** An admin can move these into the faulty queue (`damaged`). */
export const FAULTY_CONFIRMABLE_STATUSES: StockUnitStatus[] = [
  "in_warehouse",
  "returned_by_customer",
];

/** An admin can still correct the serial, attributes, condition or notes. */
export const METADATA_EDITABLE_STATUSES: StockUnitStatus[] = [
  "in_warehouse",
  "with_holder",
  "returned_by_customer",
];

/**
 * Display order for report breakdowns, following a device's lifecycle.
 * `replaced_out` is left out because no flow assigns it.
 */
export const STOCK_STATUS_ORDER: StockUnitStatus[] = [
  "in_warehouse",
  "in_transit",
  "with_holder",
  "sold",
  "returned_by_customer",
  "damaged",
  "returned_to_supplier",
  "written_off",
];

export const STOCK_STATUS_LABEL: Record<StockUnitStatus, string> = {
  in_warehouse: "In warehouse",
  in_transit: "In transit",
  with_holder: "With field holders",
  sold: "With clients",
  replaced_out: "Replaced out",
  returned_by_customer: "Returned by customer",
  damaged: "Faulty / damaged",
  returned_to_supplier: "Returned to supplier",
  written_off: "Deactivated",
};
