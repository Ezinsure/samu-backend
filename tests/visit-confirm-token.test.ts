import { describe, expect, it } from "vitest";
import {
  signVisitConfirmToken,
  verifyVisitConfirmToken,
} from "../src/lib/tokens.js";

describe("visit confirm tokens", () => {
  it("round-trips visit and agent ids", () => {
    const token = signVisitConfirmToken({
      visitId: "visit_1",
      agentId: "agent_1",
    });
    const payload = verifyVisitConfirmToken(token);
    expect(payload.typ).toBe("visit_confirm");
    expect(payload.visitId).toBe("visit_1");
    expect(payload.agentId).toBe("agent_1");
  });

  it("rejects garbage", () => {
    expect(() => verifyVisitConfirmToken("not-a-token")).toThrow();
  });
});
