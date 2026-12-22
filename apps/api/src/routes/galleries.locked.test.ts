import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A locked gallery (password, or share links only) answers GET /g/:slug with
 * what the unlock screen and the link preview need. Its content (chapters
 * with their covers, welcome text, slideshow music) comes after unlocking,
 * and the header image and the music are not served without it either.
 */
const state = vi.hoisted(() => ({
  gallery: {} as Record<string, unknown>,
  cookies: {} as Record<string, string>,
}));
const sectionFindMany = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    tenant: { findUnique: async () => ({ name: "Studio", displayName: null }) },
    file: { findMany: async () => [], findFirst: async () => null },
    gallerySection: { findMany: sectionFindMany },
  },
}));
vi.mock("../services/gallery-lookup.js", () => ({
  resolveGalleryBySlug: async () => state.gallery,
}));
vi.mock("../services/storage.js", () => ({
  presignGet: async ({ key }: { key: string }) => `https://s3.example.com/${key}`,
  presignPut: vi.fn(),
  getObjectStream: vi.fn(),
}));
vi.mock("../services/branding.js", () => ({
  isTenantBranding: vi.fn(),
  resolveGalleryBranding: async () => null,
  resolvePageFaviconUrl: async () => null,
}));

import {
  createVisitorToken,
  passwordFingerprint,
  visitorCookieName,
} from "../services/visitor.js";
import { registerGalleryRoutes } from "./galleries.js";

const G = "11111111-2222-4333-8444-555555555555";
const key = (kind: string, n = 0) => `t/t1/galleries/${G}/assets/${kind}-0123456789abcde${n}.png`;

async function get(url: string) {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.addHook("onRequest", async (req) => {
    (req as unknown as { cookies: Record<string, string> }).cookies = state.cookies;
  });
  await registerGalleryRoutes(app);
  const res = await app.inject({ url: url.replace("/api/v1", "") });
  await app.close();
  return res;
}
const meta = async () => (await get("/g/wedding")).json().gallery;

function unlockWithPassword() {
  state.cookies = {
    [visitorCookieName(G)]: createVisitorToken({
      gid: G,
      aid: null,
      pw: true,
      pwfp: passwordFingerprint("hash"),
    }),
  };
}

beforeEach(() => {
  state.cookies = {};
  sectionFindMany.mockReset().mockResolvedValue([
    { id: "s1", title: "Ceremony", description: "secret", coverFileId: null, sortIndex: 0 },
  ]);
  state.gallery = {
    id: G,
    slug: "wedding",
    tenantId: "t1",
    title: "Wedding",
    description: "Anna & Ben",
    status: "live",
    expiresAt: null,
    passwordHash: null,
    publicAccess: true,
    heroFileId: null,
    heroUrl: key("hero"),
    eventLogoUrl: key("logo"),
    slideshowAudioUrl: key("audio"),
    welcomeMarkdown: "Welcome",
    footerMarkdown: "Footer",
    tenant: { status: "active" },
  };
});

const SETTINGS = {
  downloadEnabled: true,
  downloadOriginalsEnabled: true,
  downloadWebEnabled: true,
  watermarkEnabled: true,
  commentsEnabled: true,
  ratingsEnabled: true,
  customerTagFilterEnabled: true,
  customerLabelToggleEnabled: true,
  selectionLimit: 20,
  selectionReopenAllowed: true,
};

const LOCKED: Array<[string, Record<string, unknown>]> = [
  ["password", { passwordHash: "hash" }],
  ["share links only", { publicAccess: false }],
];

describe.each(LOCKED)("locked gallery (%s)", (_name, lock) => {
  beforeEach(() => Object.assign(state.gallery, lock));

  it("sends no chapters, welcome text or music", async () => {
    const g = await meta();
    expect(g.unlocked).toBe(false);
    expect(g.sections).toEqual([]);
    expect(g.header.welcomeMarkdown).toBeNull();
    expect(g.slideshowAudioUrl).toBeNull();
    expect(sectionFindMany).not.toHaveBeenCalled();
  });

  it("does not tell what visitors may do in the gallery", async () => {
    Object.assign(state.gallery, SETTINGS);
    expect(await meta()).toMatchObject({
      downloadEnabled: false,
      downloadOriginalsEnabled: false,
      downloadWebEnabled: false,
      watermarkEnabled: false,
      commentsEnabled: false,
      ratingsEnabled: false,
      customerTagFilterEnabled: false,
      customerLabelToggleEnabled: false,
      selectionLimit: null,
      selectionReopenAllowed: false,
    });
  });

  it("keeps what the unlock screen and the link preview use", async () => {
    const g = await meta();
    expect(g).toMatchObject({
      title: "Wedding",
      description: "Anna & Ben",
      studioName: "Studio",
      footerMarkdown: "Footer",
    });
    // The preview is fetched without a cookie, through the URLs given here.
    expect((await get(g.header.heroImageUrl)).statusCode).toBe(302);
    expect((await get(g.header.eventLogoUrl)).statusCode).toBe(302);
  });

  it("serves the music and the bare header image only after unlocking", async () => {
    for (const kind of ["hero", "audio"]) {
      const res = await get(`/g/wedding/assets/${kind}`);
      expect(res.statusCode, kind).toBe(401);
      expect(res.headers.location).toBeUndefined();
    }
  });

  it("does not accept a preview link for another image", async () => {
    const url = (await meta()).header.heroImageUrl;
    // The studio replaced the image.
    state.gallery.heroUrl = key("hero", 1);
    expect((await get(url)).statusCode).toBe(401);
    // Nor does it open the music.
    expect((await get(url.replace("/hero", "/audio"))).statusCode).toBe(401);
  });
});

describe("open gallery", () => {
  it.each([
    ["public without a password", {}, () => {}],
    ["unlocked with the password", { passwordHash: "hash" }, unlockWithPassword],
  ])("%s: sends the content", async (_n, extra, unlock) => {
    Object.assign(state.gallery, SETTINGS, extra);
    unlock();
    const g = await meta();
    expect(g).toMatchObject(SETTINGS);
    expect(g.sections).toHaveLength(1);
    expect(g.header.welcomeMarkdown).toBe("Welcome");
    for (const url of [g.header.heroImageUrl, g.header.eventLogoUrl, g.slideshowAudioUrl]) {
      expect((await get(url)).statusCode).toBe(302);
    }
  });
});

describe("expired gallery", () => {
  it.each(["logo", "hero", "audio"])("does not serve the %s", async (kind) => {
    const url = kind === "hero" ? (await meta()).header.heroImageUrl : `/g/wedding/assets/${kind}`;
    state.gallery.expiresAt = new Date(Date.now() - 1000);
    expect((await get(url)).statusCode).toBe(410);
  });
});
