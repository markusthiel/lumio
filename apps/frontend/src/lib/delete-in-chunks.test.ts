import { describe, expect, it, vi } from "vitest";
import { deleteInChunks, withoutFiles } from "./delete-in-chunks";

const ids = Array.from({ length: 1100 }, (_, i) => `f${i}`);

describe("deleteInChunks", () => {
  it("sends at most 500 ids per call", async () => {
    const del = vi.fn(async (_ids: string[]) => {});
    const onPartial = vi.fn();
    await deleteInChunks(ids, del, onPartial);
    expect(del.mock.calls.map(([c]) => c.length)).toEqual([500, 500, 100]);
    expect(onPartial).not.toHaveBeenCalled();
  });

  it("reports what is already gone when a later call is refused", async () => {
    const refused = new Error("file_has_print_orders");
    const del = vi.fn(async (c: string[]) => {
      if (c.includes("f600")) throw refused;
    });
    const onPartial = vi.fn();
    await expect(deleteInChunks(ids, del, onPartial)).rejects.toBe(refused);
    expect(del).toHaveBeenCalledTimes(2);
    expect(onPartial).toHaveBeenCalledWith(new Set(ids.slice(0, 500)));
  });

  it("reports nothing when the first call is refused", async () => {
    const onPartial = vi.fn();
    await expect(
      deleteInChunks(ids, () => Promise.reject(new Error("refused")), onPartial)
    ).rejects.toThrow("refused");
    expect(onPartial).not.toHaveBeenCalled();
  });
});

describe("withoutFiles", () => {
  it("drops the deleted files, and groups that are no duplicates any more", () => {
    const group = (...names: string[]) => ({
      sha256: names[0],
      count: names.length,
      files: names.map((id) => ({ id })),
    });
    expect(
      withoutFiles([group("a", "b", "c"), group("d", "e")], new Set(["b", "e"]))
    ).toEqual([group("a", "c")]);
  });
});
