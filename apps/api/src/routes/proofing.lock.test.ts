import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Abgegebene Auswahl ist gesperrt: Änderungen erst nach „Auswahl ändern"
 * (nur wenn die Galerie das erlaubt) oder Studio-Freigabe.
 */

const accessFindFirst = vi.hoisted(() => vi.fn());
const accessUpdate = vi.hoisted(() => vi.fn());
const galleryFindUnique = vi.hoisted(() => vi.fn());
const fileFindFirst = vi.hoisted(() => vi.fn());
const selectionUpsert = vi.hoisted(() => vi.fn());
const selectionDeleteMany = vi.hoisted(() => vi.fn());
const loadVisitor = vi.hoisted(() => vi.fn());
const publish = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    galleryAccess: { findFirst: accessFindFirst, update: accessUpdate },
    gallery: { findUnique: galleryFindUnique },
    file: { findFirst: fileFindFirst },
    selection: {
      upsert: selectionUpsert,
      deleteMany: selectionDeleteMany,
      count: vi.fn().mockResolvedValue(0),
    },
  },
}));
vi.mock("./galleries.js", () => ({ loadVisitor }));
vi.mock("../services/notifier.js", () => ({
  notifyNewComment: vi.fn(),
  notifySelectionFinished: vi.fn(),
}));
vi.mock("../services/audit.js", () => ({ logEvent: vi.fn() }));
vi.mock("../services/webhooks.js", () => ({ publishEvent: vi.fn() }));
vi.mock("../services/events.js", () => ({ publish }));

import { registerProofingRoutes } from "./proofing.js";

const F = "ffffffff-ffff-4fff-8fff-ffffffffffff";

async function buildApp() {
  const app = Fastify();
  await registerProofingRoutes(app);
  await app.ready();
  return app;
}

beforeEach(() => {
  loadVisitor.mockReset().mockResolvedValue({ galleryId: "g1", accessId: "a1" });
  accessFindFirst.mockReset();
  accessUpdate.mockReset().mockResolvedValue({});
  galleryFindUnique.mockReset();
  fileFindFirst.mockReset().mockResolvedValue({ id: F });
  selectionUpsert.mockReset().mockResolvedValue({
    color: null, rating: null, liked: true, status: null,
  });
  selectionDeleteMany.mockReset().mockResolvedValue({ count: 1 });
  publish.mockReset();
});

describe("selection lock", () => {
  it("rejects changes after the selection was submitted", async () => {
    accessFindFirst.mockResolvedValue({ canSelect: true, label: "Anna", finalizedAt: new Date() });
    const app = await buildApp();
    const res = await app.inject({
      method: "PUT",
      url: `/g/s/files/${F}/selection`,
      payload: { liked: true },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("selection_finalized");
    expect(selectionUpsert).not.toHaveBeenCalled();
  });

  it("rejects removing a selection after submitting", async () => {
    accessFindFirst.mockResolvedValue({ finalizedAt: new Date() });
    const app = await buildApp();
    const res = await app.inject({ method: "DELETE", url: `/g/s/files/${F}/selection` });
    expect(res.statusCode).toBe(409);
    expect(selectionDeleteMany).not.toHaveBeenCalled();
  });

  it("allows changes while not submitted", async () => {
    accessFindFirst.mockResolvedValue({ canSelect: true, label: "Anna", finalizedAt: null });
    galleryFindUnique.mockResolvedValue({ selectionLimit: null });
    const app = await buildApp();
    const res = await app.inject({
      method: "PUT",
      url: `/g/s/files/${F}/selection`,
      payload: { liked: true },
    });
    expect(res.statusCode).toBe(200);
    expect(selectionUpsert).toHaveBeenCalled();
  });
});

describe("POST /g/:slug/selection/reopen", () => {
  it("reopens when the gallery allows it", async () => {
    galleryFindUnique.mockResolvedValue({ tenantId: "t1", selectionReopenAllowed: true });
    accessFindFirst.mockResolvedValue({ id: "a1", label: "Anna", canSelect: true, finalizedAt: new Date() });
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/g/s/selection/reopen" });
    expect(res.statusCode).toBe(200);
    expect(accessUpdate).toHaveBeenCalledWith({ where: { id: "a1" }, data: { finalizedAt: null } });
    expect(publish).toHaveBeenCalledWith("g1", expect.objectContaining({ type: "selection.reopened" }));
  });

  it("refuses when submitting is final", async () => {
    galleryFindUnique.mockResolvedValue({ tenantId: "t1", selectionReopenAllowed: false });
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/g/s/selection/reopen" });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("selection_final");
    expect(accessUpdate).not.toHaveBeenCalled();
  });

  it("needs a personal link", async () => {
    loadVisitor.mockResolvedValue({ galleryId: "g1", accessId: null });
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/g/s/selection/reopen" });
    expect(res.statusCode).toBe(403);
  });
});
