import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PLANS, STORAGE_ADDON, effectiveStorageBytes } from "./plans.js";

describe("plans", () => {
  it("never gives a more expensive plan less than a cheaper one", () => {
    const paid = [PLANS.start, PLANS.solo, PLANS.studio, PLANS.pro];
    for (let i = 1; i < paid.length; i++) {
      expect(paid[i].priceMonthlyCents).toBeGreaterThan(paid[i - 1].priceMonthlyCents);
      expect(paid[i].storageGib).toBeGreaterThan(paid[i - 1].storageGib);
      expect(paid[i].activeGalleries).toBeGreaterThanOrEqual(paid[i - 1].activeGalleries);
      expect(paid[i].teamMembers).toBeGreaterThanOrEqual(paid[i - 1].teamMembers);
    }
  });

  it("uses the same storage pack size in the worker, which books the packs", () => {
    const worker = readFileSync(
      new URL("../../../worker/tasks/billing.py", import.meta.url),
      "utf8"
    );
    const size = /^STORAGE_PACK_GIB = (\d+)$/m.exec(worker)?.[1];
    expect(Number(size)).toBe(STORAGE_ADDON.gibPerUnit);
  });

  it("adds booked packs to the storage of the plan", () => {
    expect(effectiveStorageBytes(PLANS.start, STORAGE_ADDON.gibPerUnit)).toBe(
      350n * 1024n ** 3n
    );
  });
});
