import { describe, expect, it } from "vitest";

import { calendarDaysUntil } from "./days-until";

// Local times on purpose: the result follows the calendar of the viewer.
const at = (y: number, m: number, d: number, h: number, min = 0) => new Date(y, m - 1, d, h, min);
const until = (end: Date, now: Date) => calendarDaysUntil(end.toISOString(), now);

describe("calendarDaysUntil", () => {
  it("is 0 for later today, not 1", () => {
    expect(until(at(2026, 12, 27, 12, 59), at(2026, 12, 27, 5, 45))).toBe(0);
  });
  it("is 1 for tomorrow, whatever the time", () => {
    expect(until(at(2026, 12, 28, 0, 5), at(2026, 12, 27, 23, 50))).toBe(1);
    expect(until(at(2026, 12, 28, 23, 50), at(2026, 12, 27, 0, 5))).toBe(1);
  });
  it("counts across a change of the clocks", () => {
    expect(until(at(2027, 3, 29, 12), at(2027, 3, 27, 12))).toBe(2);
    expect(until(at(2026, 10, 26, 12), at(2026, 10, 24, 12))).toBe(2);
  });
  it("is null once the moment has passed, also on the same day", () => {
    expect(until(at(2026, 12, 27, 5), at(2026, 12, 27, 6))).toBeNull();
  });
});
