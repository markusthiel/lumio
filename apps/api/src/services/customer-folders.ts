/**
 * Lumio API — folders in the customer portal (#100)
 *
 * A folder grant gives a customer (or a company) every gallery in that folder
 * and in all of its subfolders, including galleries filed there later. The
 * folder tree of a studio is small (hundreds of folders at most), so it is
 * loaded whole and walked in memory instead of with recursive SQL.
 *
 * Nothing here imports customer-auth: it is used from there.
 */
import { prisma } from "../db.js";

export interface FolderNode {
  id: string;
  parentId: string | null;
  name: string;
}

export type FolderMap = Map<string, FolderNode>;

export async function loadFolders(tenantId: string): Promise<FolderMap> {
  const rows = await prisma.galleryFolder.findMany({
    where: { tenantId },
    select: { id: true, parentId: true, name: true },
  });
  return new Map(rows.map((r) => [r.id, r]));
}

/** Guards against a broken tree (a cycle) — the folder API prevents them,
 *  this keeps a walk from running forever if one slips in anyway. */
const MAX_DEPTH = 64;

/** Is `folderId` the root itself or somewhere below it? */
export function isInSubtree(folders: FolderMap, folderId: string | null, rootId: string): boolean {
  let cur = folderId;
  for (let i = 0; cur && i < MAX_DEPTH; i++) {
    if (cur === rootId) return true;
    cur = folders.get(cur)?.parentId ?? null;
  }
  return false;
}

/** The root and every folder below it. */
export function subtreeIds(folders: FolderMap, rootId: string): Set<string> {
  const children = new Map<string, string[]>();
  for (const f of folders.values()) {
    if (!f.parentId) continue;
    children.set(f.parentId, [...(children.get(f.parentId) ?? []), f.id]);
  }
  const out = new Set<string>();
  const stack: Array<[string, number]> = [[rootId, 0]];
  while (stack.length) {
    const [id, depth] = stack.pop()!;
    if (out.has(id) || depth > MAX_DEPTH) continue;
    out.add(id);
    for (const c of children.get(id) ?? []) stack.push([c, depth + 1]);
  }
  return out;
}

/** Folders from the root down to `folderId`, both included; null when the
 *  folder is not below the root. */
export function pathFromRoot(
  folders: FolderMap,
  rootId: string,
  folderId: string
): FolderNode[] | null {
  const path: FolderNode[] = [];
  let cur: string | null = folderId;
  for (let i = 0; cur && i < MAX_DEPTH; i++) {
    const node = folders.get(cur);
    if (!node) return null;
    path.unshift(node);
    if (cur === rootId) return path;
    cur = node.parentId;
  }
  return null;
}

export interface FolderGrant {
  id: string;
  customerId: string | null;
  folderId: string;
  canDownload: boolean;
  canComment: boolean;
  canSelect: boolean;
  createdAt: Date;
}

/** Folder grants of a subject (where = customerGrantWhere(customer)). */
export async function folderGrantsFor(where: {
  tenantId: string;
  OR: Array<{ customerId: string } | { orgId: string }>;
}): Promise<FolderGrant[]> {
  const rows = await prisma.customerGrant.findMany({
    where: { ...where, folderId: { not: null } },
    select: {
      id: true,
      customerId: true,
      folderId: true,
      canDownload: true,
      canComment: true,
      canSelect: true,
      createdAt: true,
    },
  });
  return rows.map((r) => ({
    id: r.id,
    customerId: r.customerId,
    folderId: r.folderId!,
    canDownload: r.canDownload ?? true,
    canComment: r.canComment ?? true,
    canSelect: r.canSelect ?? true,
    createdAt: r.createdAt,
  }));
}

/**
 * The folder grant that covers a folder, or null. With several (one of the
 * customer's own, one of their company, or nested folders) the customer's own
 * wins, then the one closest to the folder (its rights are the more specific
 * choice), then the oldest.
 */
export function coveringFolderGrant(
  folders: FolderMap,
  grants: FolderGrant[],
  folderId: string | null
): FolderGrant | null {
  if (!folderId) return null;
  const depthTo = (rootId: string) => {
    const p = pathFromRoot(folders, rootId, folderId);
    return p ? p.length : -1;
  };
  const candidates = grants
    .map((g) => ({ g, d: depthTo(g.folderId) }))
    .filter((c) => c.d > 0);
  candidates.sort(
    (a, b) =>
      (a.g.customerId ? 0 : 1) - (b.g.customerId ? 0 : 1) ||
      a.d - b.d ||
      a.g.createdAt.getTime() - b.g.createdAt.getTime()
  );
  return candidates[0]?.g ?? null;
}
