import { describe, it, expect, vi } from "vitest";

vi.mock("../db.js", () => ({ prisma: {} }));

import {
  coveringFolderGrant,
  isInSubtree,
  pathFromRoot,
  subtreeIds,
  type FolderGrant,
  type FolderMap,
} from "./customer-folders.js";

/**
 * Folders in the customer portal (#100): a folder grant covers the folder and
 * everything below it, never anything above or beside it.
 *
 *   Werk AG (f1) › Deutschland (f2) › Stuttgart (f3)
 *                › Frankreich (f4)
 *   Archiv (f5)
 */
const folders: FolderMap = new Map(
  [
    { id: "f1", parentId: null, name: "Werk AG" },
    { id: "f2", parentId: "f1", name: "Deutschland" },
    { id: "f3", parentId: "f2", name: "Stuttgart" },
    { id: "f4", parentId: "f1", name: "Frankreich" },
    { id: "f5", parentId: null, name: "Archiv" },
  ].map((f) => [f.id, f])
);

const grant = (over: Partial<FolderGrant>): FolderGrant => ({
  id: "g",
  customerId: null,
  folderId: "f1",
  canDownload: true,
  canComment: true,
  canSelect: true,
  createdAt: new Date("2026-12-01T00:00:00Z"),
  ...over,
});

describe("folder tree", () => {
  it("covers the folder and everything below it, nothing above or beside", () => {
    expect(isInSubtree(folders, "f3", "f1")).toBe(true);
    expect(isInSubtree(folders, "f1", "f1")).toBe(true);
    expect(isInSubtree(folders, "f1", "f2")).toBe(false);
    expect(isInSubtree(folders, "f4", "f2")).toBe(false);
    expect(isInSubtree(folders, "f5", "f1")).toBe(false);
    expect(isInSubtree(folders, null, "f1")).toBe(false);
    expect([...subtreeIds(folders, "f2")].sort()).toEqual(["f2", "f3"]);
  });

  it("builds the path from the assigned folder down, not above it", () => {
    expect(pathFromRoot(folders, "f2", "f3")?.map((f) => f.name)).toEqual([
      "Deutschland",
      "Stuttgart",
    ]);
    expect(pathFromRoot(folders, "f2", "f4")).toBeNull();
  });

  it("survives a cycle in a broken tree", () => {
    const broken: FolderMap = new Map([
      ["a", { id: "a", parentId: "b", name: "A" }],
      ["b", { id: "b", parentId: "a", name: "B" }],
    ]);
    expect(isInSubtree(broken, "a", "x")).toBe(false);
    expect(pathFromRoot(broken, "x", "a")).toBeNull();
    expect(subtreeIds(broken, "a").size).toBe(2);
  });
});

describe("coveringFolderGrant", () => {
  it("prefers the customer's own grant, then the closest folder", () => {
    const company = grant({ id: "company", folderId: "f2" });
    const ownTop = grant({ id: "ownTop", customerId: "c1", folderId: "f1" });
    const ownClose = grant({ id: "ownClose", customerId: "c1", folderId: "f2" });
    expect(coveringFolderGrant(folders, [company, ownTop], "f3")?.id).toBe("ownTop");
    expect(coveringFolderGrant(folders, [ownTop, ownClose], "f3")?.id).toBe("ownClose");
  });

  it("returns null for galleries outside every assigned folder", () => {
    expect(coveringFolderGrant(folders, [grant({ folderId: "f2" })], "f4")).toBeNull();
    expect(coveringFolderGrant(folders, [grant({})], null)).toBeNull();
  });
});
