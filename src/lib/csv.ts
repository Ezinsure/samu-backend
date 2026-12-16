/**
 * CSV helpers. Long digit strings (Rwanda NIDs, account refs) must be forced
 * to text for Excel — otherwise IEEE-754 rounding turns the last digit into 0.
 */

export function csvEscape(value: string | number | null | undefined): string {
  const raw = value == null ? "" : String(value);
  if (/[",\n\r]/.test(raw)) return `"${raw.replace(/"/g, '""')}"`;
  return raw;
}

/** Excel opens `="1199…"` as text and preserves all 16 NID digits. */
export function csvExcelText(value: string | number | null | undefined): string {
  if (value == null || value === "") return "";
  const raw = String(value);
  // Nested quotes inside a CSV field: "=""1199…"""
  return `"=""${raw.replace(/"/g, '""')}"""`;
}

/**
 * Prefer Excel-text for values that look like long pure-digit IDs
 * (NID, SIM serial, account numbers). Shorter values stay plain.
 */
export function csvEscapeId(value: string | number | null | undefined): string {
  if (value == null || value === "") return "";
  const raw = String(value).trim();
  if (/^\d{11,}$/.test(raw)) return csvExcelText(raw);
  return csvEscape(raw);
}
