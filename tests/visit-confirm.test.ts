import { describe, expect, it } from "vitest";
import {
  canAgentRespondToVisitStatus,
  disputeNotePatch,
} from "../src/modules/visits/visits.service.js";

describe("visit confirmation decisions", () => {
  it("allows respond while pending or delivery_failed", () => {
    expect(canAgentRespondToVisitStatus("pending")).toBe(true);
    expect(canAgentRespondToVisitStatus("delivery_failed")).toBe(true);
    expect(canAgentRespondToVisitStatus("confirmed")).toBe(false);
    expect(canAgentRespondToVisitStatus("disputed")).toBe(false);
    expect(canAgentRespondToVisitStatus("expired")).toBe(false);
  });

  it("stores a confirm note when the agent leaves a comment", () => {
    expect(disputeNotePatch(null, "something", "confirmed")).toEqual({
      challenges: "Agent comment: something",
    });
  });

  it("stores a dispute note when challenges are empty", () => {
    expect(disputeNotePatch(null, "  Wrong day  ", "disputed")).toEqual({
      challenges: "Agent dispute: Wrong day",
    });
  });

  it("appends a dispute note without wiping existing challenges", () => {
    expect(
      disputeNotePatch("Power outage noted", "Never visited", "disputed"),
    ).toEqual({
      challenges: "Power outage noted\nAgent dispute: Never visited",
    });
  });

  it("does not duplicate an identical dispute note", () => {
    expect(
      disputeNotePatch("Agent dispute: Never visited", "Never visited", "disputed"),
    ).toEqual({});
  });
});
