import type { UserRole } from "@prisma/client";

/**
 * Irembo partners review operational content (what was done on a visit, agent
 * performance) but must never see internal GPS evidence or fraud signals:
 * coordinates, distance from the registered location, GPS validation result,
 * flag reasons and the GPS threshold.
 *
 * Every API that can return that data must pass its payload through the
 * helpers below so the rule is enforced server-side, not just hidden in the UI.
 */
export function hidesLocationEvidence(role: UserRole | undefined): boolean {
  return role === "IREMBO_PARTNER";
}

/** Placeholder returned instead of real coordinates (keeps API shapes stable). */
export const REDACTED_LOCATION = { lat: 0, lng: 0 } as const;

/** Redact the GPS / validation fields of a visit-shaped object. */
export function redactVisitEvidence<
  T extends {
    location: { lat: number; lng: number; accuracyMeters?: number };
    distanceFromRegisteredMeters: number;
    validation: string;
    flaggedReason?: string;
  },
>(visit: T): T {
  return {
    ...visit,
    location: { ...REDACTED_LOCATION },
    distanceFromRegisteredMeters: 0,
    // Reported as "accepted" so partner views never imply a flag exists.
    validation: "accepted",
    flaggedReason: undefined,
  };
}
