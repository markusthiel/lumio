import { beforeEach, describe, expect, it, vi } from "vitest";

/** A burst of comments or submitted selections reaches the studio in few
 *  mails, and every comment is still in one of them. */

const mayMailNow = vi.hoisted(() => vi.fn());
const claimDueMails = vi.hoisted(() => vi.fn());
const sendMail = vi.hoisted(() => vi.fn());
const access = vi.hoisted(() => vi.fn());
const db = vi.hoisted(() => ({ comments: [] as Record<string, unknown>[] }));

vi.mock("./mail-cooldown.js", () => ({ mayMailNow, claimDueMails }));
vi.mock("../db.js", () => {
  type Args = { where: { id: { in: string[] } }; take?: number };
  const of = (a: Args) => db.comments.filter((c) => a.where.id.in.includes(c.id as string));
  return {
    prisma: {
      tenant: { findUnique: vi.fn().mockResolvedValue(null) },
      file: { findUnique: vi.fn().mockResolvedValue({ originalFilename: "a.jpg" }) },
      gallery: {
        findUnique: vi.fn().mockResolvedValue({
          id: "g1",
          tenantId: "t1",
          title: "Wedding",
          owner: { id: "u1", email: "studio@example.test", locale: "en" },
        }),
      },
      galleryAccess: { findUnique: access },
      selection: { count: vi.fn().mockResolvedValue(7) },
      comment: {
        findMany: async (a: Args) => of(a).slice(0, a.take),
        count: async (a: Args) => of(a).length,
      },
    },
  };
});
vi.mock("./mail.js", async (original) => ({
  ...(await original<typeof import("./mail.js")>()),
  sendMail,
}));
vi.mock("./notifications.js", () => ({
  studioNotifyEnabled: vi.fn().mockResolvedValue(true),
}));

const mailWaitingOrders = vi.hoisted(() => vi.fn());
vi.mock("./print/order-digest.js", () => ({ mailWaitingOrders }));

import {
  notifyNewComment,
  notifySelectionFinished,
  sendDueStudioMails,
} from "./notifier.js";

const comment = (n: number, over: object = {}) => ({
  id: `c${n}`,
  galleryId: "g1",
  accessId: "a1",
  authorLabel: "Anna",
  body: `note number ${n}.`,
  fileId: "f1",
  annotation: null,
  file: { originalFilename: `IMG_${n}.jpg` },
  ...over,
});
const post = (n: number) => notifyNewComment({ ...comment(n), commentId: `c${n}` });
const ids = (n: number) => Array.from({ length: n }, (_, i) => `c${i + 1}`);
const due = (kind: string, list: string[]) =>
  claimDueMails.mockReturnValue([{ kind, accessId: "a1", ids: list }]);

beforeEach(() => {
  vi.clearAllMocks();
  mayMailNow.mockResolvedValue(true);
  claimDueMails.mockReturnValue([]);
  access.mockResolvedValue({ label: "Anna", galleryId: "g1", finalizedAt: new Date() });
  db.comments = [];
});

describe("comments", () => {
  it("sends the first one and holds back what the cooldown holds back", async () => {
    await post(1);
    expect(mayMailNow).toHaveBeenCalledWith("comment", "a1", "c1");
    expect(sendMail).toHaveBeenCalledTimes(1);
    mayMailNow.mockResolvedValue(false);
    await post(2);
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it("puts every held back comment into one mail", async () => {
    db.comments = [
      comment(1),
      comment(2, { body: "", annotation: { version: 2, t: 65, strokes: [{}] } }),
      comment(3),
    ];
    due("comment", ids(3));
    await sendDueStudioMails();
    expect(sendMail).toHaveBeenCalledTimes(1);
    const mail = sendMail.mock.calls[0][0];
    expect(mail.to).toBe("studio@example.test");
    expect(mail.subject).toBe('3 new comments in "Wedding"');
    for (const part of [mail.text, mail.html]) {
      for (const s of ["note number 1.", "note number 3.", "IMG_1.jpg", "IMG_2.jpg", "1:05"]) {
        expect(part).toContain(s);
      }
    }
  });

  it("says how many more there are when the mail would get too long", async () => {
    db.comments = Array.from({ length: 60 }, (_, i) => comment(i + 1));
    due("comment", ids(60));
    await sendDueStudioMails();
    const { subject, text } = sendMail.mock.calls[0][0];
    expect(subject).toContain("60");
    expect(text).toContain("note number 50.");
    expect(text).not.toContain("note number 51.");
    expect(text).toContain("10 more");
  });

  it("uses the normal mail for a single one, and none for deleted ones", async () => {
    db.comments = [comment(1)];
    due("comment", ids(2));
    await sendDueStudioMails();
    expect(sendMail.mock.calls[0][0].subject).toBe('New comment in "Wedding"');
    db.comments = [];
    await sendDueStudioMails();
    expect(sendMail).toHaveBeenCalledTimes(1);
  });
});

describe("submitted selections", () => {
  const submit = () => notifySelectionFinished({ galleryId: "g1", accessId: "a1" });

  it("holds back repeated ones and reports the latest state once", async () => {
    await submit();
    mayMailNow.mockResolvedValue(false);
    await submit();
    expect(sendMail).toHaveBeenCalledTimes(1);
    due("selection", ["a1", "a1"]);
    await sendDueStudioMails();
    expect(sendMail).toHaveBeenCalledTimes(2);
  });

  it("says nothing when the selection is open again", async () => {
    access.mockResolvedValue({ label: "Anna", galleryId: "g1", finalizedAt: null });
    due("selection", ["a1"]);
    await sendDueStudioMails();
    expect(sendMail).not.toHaveBeenCalled();
  });
});

it("hands waiting print orders to the print shop's own mail", async () => {
  due("order", ["o1", "o2"]);
  await sendDueStudioMails();
  expect(mailWaitingOrders).toHaveBeenCalledWith(["o1", "o2"]);
});
