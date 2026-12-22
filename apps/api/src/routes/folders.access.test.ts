import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Moving a folder changes which customers reach its galleries: a folder that
 * is assigned to a customer covers everything below it. A member may
 * therefore only move (like delete) a folder when they have access to every
 * gallery in it, and may not delete a folder that is assigned to a customer,
 * because the assignment would go with it. Owners and admins may do both.
 */

type Row = Record<string, unknown>;

const db = vi.hoisted(() => ({
  folders: [] as { id: string; parentId: string | null; name: string }[],
  galleries: [] as { folderId: string; ownerId: string }[],
  grants: [] as { folderId: string }[],
}));
const folderUpdate = vi.hoisted(() => vi.fn());
const folderDelete = vi.hoisted(() => vi.fn());
const logEvent = vi.hoisted(() => vi.fn());

vi.mock("../db.js", () => ({
  prisma: {
    galleryFolder: {
      findMany: async () => db.folders,
      update: folderUpdate,
      updateMany: async () => ({ count: 0 }),
      delete: folderDelete,
    },
    gallery: {
      count: async ({ where }: { where: Row }) => {
        const ids = (where.folderId as { in: string[] }).in;
        const or = where.OR as { ownerId?: string }[] | undefined;
        return db.galleries.filter(
          (g) => ids.includes(g.folderId) && (!or || or.some((c) => c.ownerId === g.ownerId))
        ).length;
      },
      updateMany: async () => ({ count: 0 }),
    },
    customerGrant: {
      count: async ({ where }: { where: Row }) =>
        db.grants.filter((g) => g.folderId === where.folderId).length,
    },
    $transaction: async (ops: Promise<unknown>[]) => Promise.all(ops),
  },
}));
vi.mock("../services/audit.js", () => ({ logEvent }));

import { registerFolderRoutes } from "./folders.js";

const ME = "u-me";
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const MIXED = id(1);
const MIXED_SUB = id(2);
const MINE = id(3);
const TARGET = id(4);
const EMPTY = id(5);

async function request(role: string, method: "PATCH" | "DELETE", url: string, payload?: Row) {
  const app = Fastify();
  app.decorateRequest("tenantId", "t1");
  app.decorateRequest("requireAuth", function () {
    return { user: { id: ME, tenantId: "t1", role } };
  });
  await registerFolderRoutes(app);
  const res = await app.inject({ method, url, payload });
  await app.close();
  return res;
}

beforeEach(() => {
  vi.clearAllMocks();
  db.folders = [
    { id: MIXED, parentId: null, name: "Mixed" },
    { id: MIXED_SUB, parentId: MIXED, name: "Sub" },
    { id: MINE, parentId: null, name: "Mine" },
    { id: TARGET, parentId: null, name: "Target" },
    { id: EMPTY, parentId: null, name: "Empty" },
  ];
  db.galleries = [
    { folderId: MIXED, ownerId: ME },
    { folderId: MIXED_SUB, ownerId: "u-other" },
    { folderId: MINE, ownerId: ME },
  ];
  db.grants = [];
  folderUpdate.mockImplementation(async ({ where, data }) => ({ id: where.id, ...data }));
  folderDelete.mockResolvedValue({});
});

describe("PATCH /folders/:id", () => {
  it("refuses a member to move a folder holding a gallery they cannot access", async () => {
    const res = await request("member", "PATCH", `/folders/${MIXED}`, { parentId: TARGET });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("folder_move_forbidden");
    expect(folderUpdate).not.toHaveBeenCalled();
    expect(logEvent).not.toHaveBeenCalled();
  });

  it("refuses a member to move such a folder to the top level", async () => {
    const res = await request("member", "PATCH", `/folders/${MIXED_SUB}`, { parentId: null });
    expect(res.statusCode).toBe(403);
    expect(folderUpdate).not.toHaveBeenCalled();
  });

  it("lets a member move a folder whose galleries they can all access, and audits it", async () => {
    const res = await request("member", "PATCH", `/folders/${MINE}`, { parentId: TARGET });
    expect(res.statusCode).toBe(200);
    expect(folderUpdate).toHaveBeenCalledTimes(1);
    expect(logEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "t1",
        actorType: "user",
        actorId: ME,
        action: "folder.update",
        targetType: "folder",
        targetId: MINE,
        payload: {
          name: "Mine",
          parentId: TARGET,
          previous: { name: "Mine", parentId: null },
        },
      })
    );
  });

  it("still lets a member rename a mixed folder, also with its unchanged parent", async () => {
    const res = await request("member", "PATCH", `/folders/${MIXED_SUB}`, {
      name: "Renamed",
      parentId: MIXED,
    });
    expect(res.statusCode).toBe(200);
  });

  it.each(["owner", "admin"])("lets an %s move any folder", async (role) => {
    const res = await request(role, "PATCH", `/folders/${MIXED}`, { parentId: TARGET });
    expect(res.statusCode).toBe(200);
  });
});

describe("DELETE /folders/:id", () => {
  it("refuses a member to delete a folder holding a gallery they cannot access", async () => {
    const res = await request("member", "DELETE", `/folders/${MIXED}`);
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("folder_delete_forbidden");
    expect(folderDelete).not.toHaveBeenCalled();
  });

  it("refuses a member to delete a folder that is assigned to a customer", async () => {
    db.grants = [{ folderId: EMPTY }];
    const res = await request("member", "DELETE", `/folders/${EMPTY}`);
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("folder_assigned_to_customer");
    expect(folderDelete).not.toHaveBeenCalled();
  });

  it("lets a member delete an unassigned folder", async () => {
    const res = await request("member", "DELETE", `/folders/${EMPTY}`);
    expect(res.statusCode).toBe(200);
    expect(folderDelete).toHaveBeenCalledTimes(1);
  });

  it.each(["owner", "admin"])("lets an %s delete an assigned folder", async (role) => {
    db.grants = [{ folderId: EMPTY }];
    const res = await request(role, "DELETE", `/folders/${EMPTY}`);
    expect(res.statusCode).toBe(200);
  });
});
