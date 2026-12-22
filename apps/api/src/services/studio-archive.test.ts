import { beforeEach, describe, expect, it, vi } from "vitest";

const cfg = vi.hoisted(() => ({ BILLING_ENABLED: true }));
const findUnique = vi.hoisted(() => vi.fn());
vi.mock("../config.js", () => ({ config: cfg }));
vi.mock("../db.js", () => ({ prisma: { billingSubscription: { findUnique } } }));

import { isStudioArchived } from "./studio-archive.js";

const day = (n: number) => new Date(Date.UTC(2026, 0, n));

beforeEach(() => {
  cfg.BILLING_ENABLED = true;
  findUnique.mockReset();
});

describe("isStudioArchived", () => {
  it.each([
    ["no subscription", null, false],
    ["active", { readOnlySince: null, archivedSince: null }, false],
    ["read-only, not archived yet", { readOnlySince: day(1), archivedSince: null }, false],
    ["archived", { readOnlySince: day(1), archivedSince: day(9) }, true],
    ["archived in the same moment", { readOnlySince: day(1), archivedSince: day(1) }, true],
    // Reactivation through Stripe clears readOnlySince only.
    ["reactivated, old archive flag", { readOnlySince: null, archivedSince: day(9) }, false],
    ["lapsed again, old archive flag", { readOnlySince: day(20), archivedSince: day(9) }, false],
  ])("%s", async (_n, sub, archived) => {
    findUnique.mockResolvedValue(sub);
    expect(await isStudioArchived("t1")).toBe(archived);
  });

  it("does not ask without billing", async () => {
    cfg.BILLING_ENABLED = false;
    expect(await isStudioArchived("t1")).toBe(false);
    expect(findUnique).not.toHaveBeenCalled();
  });
});
