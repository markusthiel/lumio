import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * requestZipDownload(): one ZIP per identical request, even when they come
 * in parallel, and caps on the customer ZIPs that are waiting or being
 * built. Every ad-hoc selection is a ZIP of its own, so without a cap one
 * visitor could occupy the worker for everyone. The cap per requester comes
 * first: with shared caps only, one visitor could lock out all others.
 *
 * The fake database yields between statements, so checks and inserts of
 * parallel requests interleave unless they hold the same advisory lock.
 */

interface Row {
  id: string;
  galleryId: string;
  accessId: string | null;
  source: string;
  fileIdsHash: string | null;
  requesterHash: string | null;
  variant: string;
  status: string;
  storageKey: string | null;
  partCount: number;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const db = vi.hoisted(() => ({
  rows: [] as Row[],
  locks: new Map<string, Promise<void>>(),
  enqueue: vi.fn(),
  tenantFindUnique: vi.fn(),
  transactions: 0,
  open: 0,
  maxOpen: 0,
}));

/** Tenant of a gallery in this fake: "t1-g3" belongs to "t1". */
const tenantOf = (galleryId: string) => galleryId.split("-")[0];

vi.mock("../db.js", () => {
  const tick = () => new Promise((r) => setImmediate(r));
  type Where = Record<string, unknown> & {
    status?: string | { in: string[] };
    updatedAt?: { gt: Date };
    gallery?: { tenantId: string };
  };
  const match = (row: Row, where: Where) =>
    Object.entries(where).every(([k, v]) => {
      if (k === "status" && typeof v === "object") return where.status && (v as { in: string[] }).in.includes(row.status);
      if (k === "fileIdsHash" && v !== null && typeof v === "object") return row.fileIdsHash !== null;
      if (k === "updatedAt") return row.updatedAt > (v as { gt: Date }).gt;
      if (k === "gallery") return tenantOf(row.galleryId) === where.gallery?.tenantId;
      return row[k as keyof Row] === v;
    });
  const zipDownload = {
    findFirst: async ({ where }: { where: Where }) => {
      await tick();
      return db.rows.filter((r) => match(r, where)).at(-1) ?? null;
    },
    findMany: async ({ where }: { where: Where }) => {
      await tick();
      return db.rows.filter((r) => match(r, where));
    },
    create: async ({ data }: { data: Partial<Row> }) => {
      await tick();
      const row = {
        id: `zip-${db.rows.length + 1}`,
        storageKey: null,
        partCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...data,
      } as Row;
      db.rows.push(row);
      return row;
    },
    update: async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
      await tick();
      return Object.assign(db.rows.find((r) => r.id === where.id)!, data, { updatedAt: new Date() });
    },
    updateMany: async ({ where, data }: { where: Where; data: Partial<Row> }) => {
      await tick();
      const hit = db.rows.filter((r) => match(r, where));
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    },
  };
  return {
    prisma: {
      zipDownload,
      tenant: { findUnique: db.tenantFindUnique },
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
        db.transactions++;
        db.maxOpen = Math.max(db.maxOpen, ++db.open);
        const release: (() => void)[] = [];
        try {
          return await fn({
            zipDownload,
            // SELECT pg_advisory_xact_lock(hashtext(<name>))
            $executeRaw: async (_sql: TemplateStringsArray, name: string) => {
              const before = db.locks.get(name) ?? Promise.resolve();
              db.locks.set(
                name,
                before.then(() => new Promise<void>((r) => release.push(r)))
              );
              await before;
              await tick();
            },
          });
        } finally {
          release.forEach((r) => r());
          db.open--;
        }
      },
    },
  };
});
vi.mock("./queue.js", () => ({
  Queues: { ZIP_BUILD: "zip" },
  enqueue: db.enqueue,
}));

import {
  MAX_OPEN_CUSTOMER_ZIPS_PER_GALLERY,
  MAX_OPEN_CUSTOMER_ZIPS_PER_REQUESTER,
  MAX_OPEN_CUSTOMER_ZIPS_PER_TENANT,
  requestZipDownload,
} from "./zip.js";

const HOUR = 3600 * 1000;

function request(fileIds: string[] | null, over: Partial<Parameters<typeof requestZipDownload>[0]> = {}) {
  return requestZipDownload({
    tenantId: "t1",
    galleryId: "t1-g1",
    accessId: null,
    source: "customer",
    clientIp: "192.0.2.1",
    fileIds,
    label: "picked",
    ...over,
  });
}

/** `n` distinct selections in parallel; returns accepted and refused. */
async function burst(n: number, over: (i: number) => Parameters<typeof request>[1] = () => ({})) {
  const res = await Promise.allSettled(
    Array.from({ length: n }, (_, i) => request([`f${i}`], over(i)))
  );
  const refused = res.filter((r) => r.status === "rejected").map((r) => r.reason);
  return { accepted: n - refused.length, refused };
}

beforeEach(() => {
  db.rows = [];
  db.locks.clear();
  db.transactions = 0;
  db.maxOpen = 0;
  db.tenantFindUnique.mockReset().mockResolvedValue({ zipPartMaxMib: null });
  db.enqueue.mockReset().mockResolvedValue("1-0");
});

describe("identical requests", () => {
  it.each([["whole gallery", null], ["selection", ["a", "b"]]])(
    "%s: parallel requests share one row and one job",
    async (_name, fileIds) => {
      const res = await Promise.all(Array.from({ length: 5 }, () => request(fileIds)));
      expect(new Set(res.map((r) => r.id)).size).toBe(1);
      expect(db.rows).toHaveLength(1);
      expect(db.enqueue).toHaveBeenCalledTimes(1);
    }
  );

  it("starts a new build when the old job was evidently lost", async () => {
    const first = await request(null);
    db.rows[0].updatedAt = new Date(Date.now() - 25 * HOUR);
    const second = await request(null);
    expect(second.id).toBe(first.id);
    expect(db.enqueue).toHaveBeenCalledTimes(2);
  });

  it("does not leave a row waiting for a job that could not be queued", async () => {
    db.enqueue.mockRejectedValueOnce(new Error("redis down"));
    await expect(request(null)).rejects.toThrow("redis down");
    expect(db.rows[0].status).toBe("failed");
  });
});

it("leaves no row behind when the studio's settings cannot be read", async () => {
  db.tenantFindUnique.mockRejectedValueOnce(new Error("pool timeout"));
  await expect(request(null)).rejects.toThrow("pool timeout");
  expect(db.rows.filter((r) => r.status === "pending")).toHaveLength(0);
  await expect(request(null)).resolves.toMatchObject({ status: "pending" });
  expect(db.enqueue).toHaveBeenCalledTimes(1);
});

const PER_REQUESTER = MAX_OPEN_CUSTOMER_ZIPS_PER_REQUESTER;
const PER_GALLERY = MAX_OPEN_CUSTOMER_ZIPS_PER_GALLERY;
const PER_TENANT = MAX_OPEN_CUSTOMER_ZIPS_PER_TENANT;

/** A different visitor for every i. */
const visitor = (i: number) => ({ clientIp: `198.51.100.${i}` });

describe("cap per requester", () => {
  it("stays clearly below the shared caps", () => {
    // One person can be two requesters: with the share link and without.
    expect(PER_REQUESTER * 2).toBeLessThan(PER_GALLERY);
    expect(PER_GALLERY * 2).toBeLessThan(PER_TENANT);
  });

  it.each([
    ["client address", { clientIp: "192.0.2.1" }],
    ["share link", { accessId: "a1" }],
  ])("holds for a parallel burst, by %s", async (_name, who) => {
    const { accepted, refused } = await burst(PER_REQUESTER + 5, () => who);
    expect(accepted).toBe(PER_REQUESTER);
    expect(db.enqueue).toHaveBeenCalledTimes(PER_REQUESTER);
    // server.ts answers { error: err.name } with err.statusCode.
    expect(refused[0]).toMatchObject({ name: "too_many_zip_requests", statusCode: 429 });
  });

  it("refuses without waiting for the lock once the cap is reached", async () => {
    await burst(PER_REQUESTER);
    const before = db.transactions;
    expect((await burst(20, () => ({ galleryId: "t1-g2" }))).accepted).toBe(0);
    expect(db.transactions).toBe(before);
  });

  it("a simultaneous burst holds one connection, not one per request", async () => {
    const { accepted } = await burst(PER_REQUESTER + 20);
    expect(accepted).toBe(PER_REQUESTER);
    expect(db.maxOpen).toBe(1);
    expect(db.transactions).toBe(PER_REQUESTER);
  });

  it("identical requests for the last place all get the same ZIP", async () => {
    await burst(PER_REQUESTER - 1);
    const res = await Promise.all(
      Array.from({ length: 10 }, async (_, i) => {
        for (let n = 0; n < i; n++) await new Promise((r) => setImmediate(r));
        return request(["last"]);
      })
    );
    expect(new Set(res.map((r) => r.id)).size).toBe(1);
  });

  it("does not block anybody else, in this gallery or another", async () => {
    await burst(PER_REQUESTER + 5);
    await expect(request(["x"])).rejects.toMatchObject({ statusCode: 429 });
    await expect(request(["x"], visitor(2))).resolves.toBeTruthy();
    // Same address, but with a share link of their own.
    await expect(request(["x"], { accessId: "a1" })).resolves.toBeTruthy();
    await expect(request(["x"], { accessId: "a2" })).resolves.toBeTruthy();
    await expect(request(["x"], { galleryId: "t1-g2", ...visitor(3) })).resolves.toBeTruthy();
  });

  it("holds across the galleries of a studio, not across studios", async () => {
    const { accepted } = await burst(PER_REQUESTER + 5, (i) => ({ galleryId: `t1-g${i}` }));
    expect(accepted).toBe(PER_REQUESTER);
    await expect(request(["x"], { tenantId: "t2", galleryId: "t2-g1" })).resolves.toBeTruthy();
  });

  it("counts a share link once, whatever address it is used from", async () => {
    const { accepted } = await burst(PER_REQUESTER + 5, (i) => ({ accessId: "a1", ...visitor(i) }));
    expect(accepted).toBe(PER_REQUESTER);
  });

  it("treats an IPv6 network and a mapped IPv4 address as one client", async () => {
    const v6 = await burst(PER_REQUESTER + 5, (i) => ({ clientIp: `2001:db8:0:1::${i + 1}` }));
    expect(v6.accepted).toBe(PER_REQUESTER);
    await expect(request(["x"], { clientIp: "2001:db8:0:1:ffff:1:2:3" })).rejects.toMatchObject({
      statusCode: 429,
    });
    await expect(request(["x"], { clientIp: "2001:db8:0:2::1" })).resolves.toBeTruthy();

    await burst(PER_REQUESTER, () => ({ galleryId: "t1-g2" }));
    await expect(request(["y"], { clientIp: "::ffff:192.0.2.1" })).rejects.toMatchObject({
      statusCode: 429,
    });
  });

  it.each(["ready", "failed", "expired"])("frees the place when a ZIP is %s", async (status) => {
    await burst(PER_REQUESTER);
    await expect(request(["new"])).rejects.toMatchObject({ statusCode: 429 });
    Object.assign(db.rows[0], { status, storageKey: status === "ready" ? "k" : null });
    await expect(request(["new"])).resolves.toMatchObject({ status: "pending" });
    await expect(request(["new2"])).rejects.toMatchObject({ statusCode: 429 });
  });

  it("frees the place when the job could not be queued or was lost", async () => {
    await burst(PER_REQUESTER - 1);
    db.enqueue.mockRejectedValueOnce(new Error("redis down"));
    await expect(request(["a"])).rejects.toThrow("redis down");
    await expect(request(["b"])).resolves.toBeTruthy();
    await expect(request(["c"])).rejects.toMatchObject({ statusCode: 429 });
    db.rows.forEach((r) => (r.updatedAt = new Date(Date.now() - 25 * HOUR)));
    await expect(request(["c"])).resolves.toBeTruthy();
  });

  it("charges a ZIP that is built again to who asks for it now", async () => {
    await request(["a"]);
    db.rows[0].status = "failed";
    await request(["a"], visitor(2));
    const { accepted } = await burst(PER_REQUESTER);
    expect(accepted).toBe(PER_REQUESTER);
  });

  it("stores no address", async () => {
    await request(["a"]);
    expect(JSON.stringify(db.rows)).not.toContain("192.0.2.1");
    expect(db.rows[0].requesterHash).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("shared caps", () => {
  it("per gallery", async () => {
    const { accepted } = await burst(PER_GALLERY + 5, visitor);
    expect(accepted).toBe(PER_GALLERY);
  });

  it("per studio, across its galleries", async () => {
    const { accepted } = await burst(PER_TENANT + 5, (i) => ({
      galleryId: `t1-g${i % 10}`,
      ...visitor(i),
    }));
    expect(accepted).toBe(PER_TENANT);
    await expect(request(["x"], { tenantId: "t2", galleryId: "t2-g1" })).resolves.toBeTruthy();
  });

  it("do not limit the studio itself", async () => {
    await burst(PER_GALLERY, visitor);
    await expect(request(["s"], { source: "studio" })).resolves.toBeTruthy();
  });
});

describe("with every cap reached", () => {
  beforeEach(async () => {
    await burst(PER_REQUESTER);
    await burst(PER_TENANT, (i) => ({ galleryId: `t1-g${1 + (i % 10)}`, ...visitor(i) }));
    await expect(request(["new"])).rejects.toMatchObject({ statusCode: 429 });
    await expect(request(["new"], { accessId: "a9" })).rejects.toMatchObject({ statusCode: 429 });
  });

  it("the whole gallery can still be requested, in every variant", async () => {
    const before = db.rows.length;
    for (const variant of ["original", "web"] as const) {
      const res = await Promise.all(
        Array.from({ length: 5 }, (_, i) => request(null, { variant, ...visitor(i) }))
      );
      expect(new Set(res.map((r) => r.id)).size).toBe(1);
    }
    expect(db.rows).toHaveLength(before + 2);
  });

  it("open and finished ZIPs are still returned", async () => {
    await expect(request(["f0"])).resolves.toMatchObject({ id: db.rows[0].id });
    Object.assign(db.rows[0], { status: "ready", storageKey: "k" });
    await expect(request(["f0"], visitor(99))).resolves.toMatchObject({ status: "ready" });
  });
});

it("a ZIP of the whole gallery takes no place", async () => {
  await request(null);
  await request(null, { variant: "web" });
  expect((await burst(PER_REQUESTER)).accepted).toBe(PER_REQUESTER);
});
