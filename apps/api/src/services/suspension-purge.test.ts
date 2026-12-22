import { describe, expect, it } from "vitest";

import { NO_BILLING_SUSPENSION, plannedPurgeDate } from "./suspension-purge.js";

/** The date the super admin sees. The rules of the deletion itself run in the
 *  database: suspension-purge.db.test.ts. */
const DAY = 86_400_000;
const day = (n: number) => new Date(Date.UTC(2027, 0, 1) + n * DAY);
const tenant = { ...NO_BILLING_SUSPENSION, status: "suspended", billingSuspendedAt: day(30) };
const sub = {
  comped: false,
  readOnlySince: day(0),
  purgeScheduledFor: day(365),
  purgeDateAnnounced: false,
};

describe("plannedPurgeDate", () => {
  it("is 90 days after the suspension until the owners were told a date", () => {
    expect(plannedPurgeDate(tenant, sub)).toEqual(day(120));
    const told = { ...tenant, billingPurgeAt: day(140), billingPurgeNoticeMailedAt: day(110) };
    expect(plannedPurgeDate(told, sub)).toEqual(day(140));
  });

  it("ignores the date of an earlier suspension", () => {
    const old = { ...tenant, billingPurgeAt: day(10), billingPurgeNoticeMailedAt: day(5) };
    expect(plannedPurgeDate(old, sub)).toEqual(day(120));
  });

  it("is the date announced before the update, unless the 90 days end later", () => {
    const announced = { ...sub, purgeDateAnnounced: true };
    expect(plannedPurgeDate(tenant, announced)).toEqual(day(365));
    expect(plannedPurgeDate(tenant, { ...announced, purgeScheduledFor: day(100) })).toEqual(day(120));
  });

  it.each([
    ["suspended by hand", { ...tenant, billingSuspendedAt: null }, sub],
    ["active", { ...tenant, status: "active" }, sub],
    ["archived", { ...tenant, status: "archived" }, sub],
    ["free plan", tenant, { ...sub, comped: true }],
    ["paid", tenant, { ...sub, readOnlySince: null }],
    ["no subscription", tenant, null],
    ["reactivation failed halfway", tenant, { ...sub, readOnlySince: day(31) }],
  ])("is empty for a studio that is not to be deleted: %s", (_name, t, s) => {
    expect(plannedPurgeDate(t, s)).toBeNull();
  });
});
