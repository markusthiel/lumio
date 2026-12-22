import { describe, expect, it } from "vitest";
import { formatEventData } from "./print-order-events";

describe("formatEventData", () => {
  it("spells out nested values instead of [object Object]", () => {
    expect(
      formatEventData({ reason: "damaged", stripeRefund: { refunded: false, reason: "x" } })
    ).toBe("reason: damaged · stripeRefund.refunded: false · stripeRefund.reason: x");
  });

  it("leaves out empty values and the sweeper flag", () => {
    expect(formatEventData({ reason: null, note: "", sweeper: true, a: { b: null } })).toBe("");
    expect(formatEventData(null)).toBe("");
  });
});
