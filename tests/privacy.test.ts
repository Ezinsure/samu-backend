import { describe, expect, it } from "vitest";
import {
  hidesLocationEvidence,
  redactVisitEvidence,
} from "../src/lib/privacy.js";

describe("location evidence privacy", () => {
  it("only Irembo partners are denied GPS evidence", () => {
    expect(hidesLocationEvidence("IREMBO_PARTNER")).toBe(true);
    for (const role of [
      "ADMIN",
      "OPERATIONS_MANAGER",
      "MD_VIEWER",
      "TERRITORY_COORDINATOR",
      "COMMUNITY_OPPORTUNITY_ASSOCIATE",
      "AGENT",
    ] as const) {
      expect(hidesLocationEvidence(role)).toBe(false);
    }
  });

  it("redacts coordinates, distance, validation and flag reason", () => {
    const visit = {
      id: "v1",
      purpose: "Support",
      location: { lat: -1.95, lng: 30.06, accuracyMeters: 8 },
      distanceFromRegisteredMeters: 950,
      validation: "flagged",
      flaggedReason: "GPS distance 950m above threshold (200m)",
    };
    const out = redactVisitEvidence(visit);
    expect(out.purpose).toBe("Support");
    expect(out.location).toEqual({ lat: 0, lng: 0 });
    expect(out.distanceFromRegisteredMeters).toBe(0);
    expect(out.validation).toBe("accepted");
    expect(out.flaggedReason).toBeUndefined();
    // The original object must not be mutated.
    expect(visit.location.lat).toBe(-1.95);
  });
});
