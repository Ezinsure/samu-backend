/**
 * Canonical form of a device serial: uppercase, with all whitespace removed.
 *
 * Every serial must pass through here before it is stored or looked up.
 * `StockUnit` is unique on `[typeId, serial]`, so " hbb 20931" and "HBB20931"
 * would otherwise become two records for the same physical device.
 */
export function normalizeSerial(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/g, "");
}
