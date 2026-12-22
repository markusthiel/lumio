import { beforeEach, describe, expect, it, vi } from "vitest";

const update = vi.hoisted(() => vi.fn());
const sendMail = vi.hoisted(() => vi.fn());
vi.mock("../db.js", () => ({
  prisma: {
    broadcast: {
      findUnique: vi.fn(async () => ({
        id: "b1",
        status: "pending",
        audience: "all_owners",
        subject: "S",
        bodyMarkdown: "B",
        sentCount: 0,
        failedCount: 0,
        optedOutSkippedCount: 0,
      })),
      update,
    },
    user: {
      findMany: vi.fn(async () => [{ id: "u1", email: "a@example.com", locale: "en" }]),
      findUnique: vi.fn(async () => ({ broadcastOptOut: false, broadcastOptOutToken: "t" })),
    },
  },
}));
vi.mock("./mail.js", () => ({ sendMail }));

import { processBroadcast } from "./broadcast.js";

describe("processBroadcast", () => {
  beforeEach(() => update.mockReset());

  it("counts a mail that did not go out as failed", async () => {
    sendMail.mockResolvedValue(false);
    await processBroadcast("b1");
    expect(update.mock.calls.at(-1)?.[0].data).toMatchObject({
      status: "failed",
      sentCount: 0,
      failedCount: 1,
    });
  });

  it("counts a sent mail as sent", async () => {
    sendMail.mockResolvedValue(true);
    await processBroadcast("b1");
    expect(update.mock.calls.at(-1)?.[0].data).toMatchObject({
      status: "finished",
      sentCount: 1,
      failedCount: 0,
    });
  });
});
