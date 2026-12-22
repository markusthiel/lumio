import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The cover on a landing page or in the customer portal must not show a file
 * visitors cannot see, also when the studio picked that file as the hero.
 */
const queryRaw = vi.hoisted(() => vi.fn());
const renditionFindMany = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: { $queryRaw: queryRaw, rendition: { findMany: renditionFindMany } },
}));

import { resolveCoverThumbs } from "./gallery-covers.js";

const GALLERY = { id: "g1", heroFileId: "f1" };
let hero: { status: string; publicVisibility: string };

beforeEach(() => {
  hero = { status: "ready", publicVisibility: "visible" };
  queryRaw.mockReset().mockResolvedValue([{ gid: "g1", key: "first", width: 1, height: 1 }]);
  renditionFindMany.mockReset().mockImplementation(async ({ where }) => {
    const f = where.file ?? {};
    const match =
      (f.status ?? hero.status) === hero.status &&
      (f.publicVisibility ?? hero.publicVisibility) === hero.publicVisibility;
    return match
      ? [
          {
            storageKey: "hero",
            width: 1,
            height: 1,
            file: { id: "f1", galleryId: "g1", collectionLinks: [] },
          },
        ]
      : [];
  });
});

const cover = async (publicOnly: boolean) =>
  (await resolveCoverThumbs([GALLERY], { publicOnly })).get("g1")?.storageKey;

describe("resolveCoverThumbs", () => {
  it("prefers the hero file", async () => {
    expect(await cover(true)).toBe("hero");
  });

  it.each([
    { status: "hidden", publicVisibility: "visible" },
    { status: "ready", publicVisibility: "hidden" },
    { status: "ready", publicVisibility: "rejected" },
  ])("falls back to the first visible image for visitors: $status/$publicVisibility", async (h) => {
    hero = h;
    expect(await cover(true)).toBe("first");
    // The studio's own list keeps showing its choice.
    expect(await cover(false)).toBe("hero");
  });
});
