import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { errors } from "./errors.js";

/** CID used when the holiday banner is sent as an inline email image. */
export const HOLIDAY_HEADER_CID = "samu-email-header";
export const HOLIDAY_HEADER_FILE_NAME = "holiday-header.png";
export const HOLIDAY_HEADER_CONTENT_TYPE = "image/png";
export const HOLIDAY_HEADER_ALT =
  "Season's Greetings — with appreciation from Solektra";

let cached: Buffer | null = null;

function candidatePaths(): string[] {
  return [
    join(process.cwd(), "assets", "email", HOLIDAY_HEADER_FILE_NAME),
    join(process.cwd(), "backend", "assets", "email", HOLIDAY_HEADER_FILE_NAME),
  ];
}

/** Built-in professional holiday banner, read once from disk. */
export function loadHolidayHeaderImage(): Buffer {
  if (cached) return cached;
  for (const path of candidatePaths()) {
    if (!existsSync(path)) continue;
    cached = readFileSync(path);
    return cached;
  }
  throw errors.badRequest("Holiday header image is unavailable");
}

export function holidayHeaderDataUrl(): string {
  return `data:${HOLIDAY_HEADER_CONTENT_TYPE};base64,${loadHolidayHeaderImage().toString("base64")}`;
}
