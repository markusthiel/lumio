import { describe, it, expect, vi, beforeEach } from "vitest";

const store = new Map<string, Buffer>();
const enqueue = vi.fn(async () => "1-0");
vi.mock("./queue.js", () => ({
  Queues: { FILE_PROCESSING: "lumio:jobs:file_processing" },
  enqueue: (...a: unknown[]) => enqueue(...(a as [])),
  queueRedis: () => ({
    getBuffer: async (k: string) => store.get(k) ?? null,
    del: async (k: string) => store.delete(k),
  }),
}));
vi.mock("../logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));

const { renderCommentSnapshot } = await import("./comment-snapshot.js");

describe("renderCommentSnapshot", () => {
  beforeEach(() => {
    store.clear();
    enqueue.mockClear();
  });

  it("enqueues the job and returns the image once the worker stored it", async () => {
    setTimeout(
      () => store.set("lumio:comment_snapshot:c1", Buffer.from("jpeg")),
      20
    );
    const buf = await renderCommentSnapshot("c1", { waitMs: 1000, pollMs: 5 });
    expect(enqueue).toHaveBeenCalledWith("lumio:jobs:file_processing", {
      type: "render_comment_snapshot",
      commentId: "c1",
    });
    expect(buf?.toString()).toBe("jpeg");
    expect(store.has("lumio:comment_snapshot:c1")).toBe(false);
  });

  it("returns null right away when the worker signals failure", async () => {
    store.set("lumio:comment_snapshot:c2", Buffer.alloc(0));
    const t0 = Date.now();
    expect(await renderCommentSnapshot("c2", { waitMs: 1000, pollMs: 5 })).toBeNull();
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it("gives up after the wait time", async () => {
    expect(await renderCommentSnapshot("c3", { waitMs: 30, pollMs: 5 })).toBeNull();
  });
});
