import { describe, expect, it } from "vitest";
import { classifyAttendance } from "../src/modules/training/training.service.js";

const TODAY = "2026-12-17";

describe("classifyAttendance", () => {
  it("counts a recorded check-in as attended whatever the date", () => {
    expect(
      classifyAttendance({
        date: "2026-01-01",
        today: TODAY,
        attendanceOpen: false,
        attended: true,
      }),
    ).toBe("attended");
  });

  it("does not penalise sessions in the future", () => {
    expect(
      classifyAttendance({
        date: "2026-12-20",
        today: TODAY,
        attendanceOpen: true,
        attended: false,
      }),
    ).toBe("upcoming");
  });

  it("keeps today's session open (not a miss) while check-in is open", () => {
    expect(
      classifyAttendance({
        date: TODAY,
        today: TODAY,
        attendanceOpen: true,
        attended: false,
      }),
    ).toBe("open");
  });

  it("marks a closed or past session without a check-in as missed", () => {
    expect(
      classifyAttendance({
        date: TODAY,
        today: TODAY,
        attendanceOpen: false,
        attended: false,
      }),
    ).toBe("missed");
    expect(
      classifyAttendance({
        date: "2026-12-01",
        today: TODAY,
        attendanceOpen: true,
        attended: false,
      }),
    ).toBe("missed");
  });
});
