import type { UserRole } from "@prisma/client";

/**
 * Product-facing staff roles.
 * Operations Manager is near-admin (inventory, users, performance logging)
 * but cannot create or promote ADMIN accounts.
 */
export const PRODUCT_STAFF_ROLES = [
  "ADMIN",
  "OPERATIONS_MANAGER",
  "TERRITORY_COORDINATOR",
  "COMMUNITY_OPPORTUNITY_ASSOCIATE",
  "IREMBO_PARTNER",
] as const satisfies readonly UserRole[];

/** Roles that may still exist in DB but are hidden from create/edit pickers. */
export const LEGACY_HIDDEN_ROLES = [
  "MD_VIEWER",
] as const satisfies readonly UserRole[];

export const CREATABLE_USER_ROLES = [
  ...PRODUCT_STAFF_ROLES,
  "AGENT",
] as const satisfies readonly UserRole[];

/** Roles an Operations Manager may assign (never ADMIN). */
export const OPS_CREATABLE_USER_ROLES = [
  "OPERATIONS_MANAGER",
  "TERRITORY_COORDINATOR",
  "COMMUNITY_OPPORTUNITY_ASSOCIATE",
  "AGENT",
] as const satisfies readonly UserRole[];

export function isAdmin(role: UserRole): boolean {
  return role === "ADMIN";
}

export function isOpsManager(role: UserRole): boolean {
  return role === "OPERATIONS_MANAGER";
}

/** Admin or Operations Manager — head-office operators. */
export function isHoStaff(role: UserRole): boolean {
  return role === "ADMIN" || role === "OPERATIONS_MANAGER";
}

export function isTc(role: UserRole): boolean {
  return role === "TERRITORY_COORDINATOR";
}

export function isCoa(role: UserRole): boolean {
  return role === "COMMUNITY_OPPORTUNITY_ASSOCIATE";
}

export function isIremboPartner(role: UserRole): boolean {
  return role === "IREMBO_PARTNER";
}

/** National (unscoped) readers — Admin plus Ops/MD/Irembo partner. */
export function isNationalReader(role: UserRole): boolean {
  return (
    role === "ADMIN" ||
    role === "OPERATIONS_MANAGER" ||
    role === "MD_VIEWER" ||
    role === "IREMBO_PARTNER"
  );
}

/** Roles that can mutate operational data. */
export function canWrite(role: UserRole): boolean {
  return (
    role === "ADMIN" ||
    role === "OPERATIONS_MANAGER" ||
    role === "TERRITORY_COORDINATOR" ||
    role === "COMMUNITY_OPPORTUNITY_ASSOCIATE" ||
    role === "AGENT" ||
    role === "IREMBO_PARTNER"
  );
}

/** Head-office style reviewers (Admin + Ops). */
export function isHoReviewer(role: UserRole): boolean {
  return role === "ADMIN" || role === "OPERATIONS_MANAGER";
}

/** Inventory admin surface (intake, assign, reports, faulty). */
export function canManageInventory(role: UserRole): boolean {
  return isHoStaff(role);
}

/** User directory management (with role-assignment restrictions for Ops). */
export function canManageUsers(role: UserRole): boolean {
  return isHoStaff(role);
}

/** Log walk-in / office COA performance evidence without being scored. */
export function canLogPerformance(role: UserRole): boolean {
  return (
    role === "ADMIN" ||
    role === "OPERATIONS_MANAGER" ||
    role === "COMMUNITY_OPPORTUNITY_ASSOCIATE"
  );
}

/** Only COAs are measured against monthly imihigo targets. */
export function hasPerformanceTargets(role: UserRole): boolean {
  return isCoa(role);
}
