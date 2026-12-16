/**
 * Lumio API — galleries in the customer portal (#100, part 2)
 *
 * A customer sees a gallery when an access (GalleryAccess) of it is assigned
 * to them or to their company. One card per gallery: with two accesses (their
 * own and the company's) the card shows the one they would open the gallery
 * with, the same rule as the unlock in GET /g/:slug (own wins).
 */
import { prisma } from "../db.js";
import { resolveCoverThumbs } from "./gallery-covers.js";
import {
  customerGrantWhere,
  pickCustomerAccess,
  type CustomerContext,
} from "./customer-auth.js";
import {
  coveringFolderGrant,
  folderGrantsFor,
  isInSubtree,
  loadFolders,
  pathFromRoot,
  subtreeIds,
  type FolderGrant,
  type FolderMap,
} from "./customer-folders.js";

export type SelectionState =
  /** The studio did not allow selecting with this access. */
  | { kind: "none" }
  /** Selecting allowed, nothing picked yet. */
  | { kind: "open" }
  | { kind: "progress"; selected: number; total: number; limit: number | null }
  /** The customer clicked "finish selection". */
  | { kind: "done"; selected: number };

export interface PortalGallery {
  slug: string;
  title: string;
  createdAt: Date;
  fileCount: number;
  cover: { url: string; width: number | null; height: number | null } | null;
  selection: SelectionState;
}

/** The galleries of a customer, newest first. Only live, unexpired galleries
 *  with an unexpired access: what the customer could actually open. */
async function customerGalleryRows(
  customer: CustomerContext["customer"],
  opts: { slug?: string; galleryIds?: string[]; includeDerived?: boolean } = {}
) {
  const { slug } = opts;
  const now = new Date();
  const grants = await prisma.customerGrant.findMany({
    where: {
      ...customerGrantWhere(customer),
      // The overview lists directly assigned galleries; those that came
      // through a folder are shown inside the folder.
      ...(opts.includeDerived ? {} : { viaFolderGrantId: null }),
      galleryAccess: {
        OR: [{ expiresAt: null }, { expiresAt: { gte: now } }],
        gallery: {
          tenantId: customer.tenantId,
          status: "live",
          OR: [{ expiresAt: null }, { expiresAt: { gte: now } }],
          ...(slug ? { slug } : {}),
          ...(opts.galleryIds ? { id: { in: opts.galleryIds } } : {}),
        },
      },
    },
    select: {
      customerId: true,
      viaFolderGrantId: true,
      viaFolderGrant: { select: { folderId: true } },
      galleryAccess: {
        select: {
          id: true,
          createdAt: true,
          canSelect: true,
          finalizedAt: true,
          gallery: {
            select: {
              id: true,
              slug: true,
              title: true,
              createdAt: true,
              heroFileId: true,
              selectionLimit: true,
              folderId: true,
            },
          },
        },
      },
    },
  });
  // Derived grants count only while the gallery is still in the folder.
  let valid = grants;
  if (grants.some((g) => g.viaFolderGrantId)) {
    const folders = await loadFolders(customer.tenantId);
    valid = grants.filter(
      (g) =>
        !g.viaFolderGrantId ||
        (!!g.viaFolderGrant?.folderId &&
          isInSubtree(folders, g.galleryAccess!.gallery.folderId, g.viaFolderGrant.folderId))
    );
  }
  // One entry per gallery, the access the customer would open it with.
  const byGallery = new Map<string, typeof grants>();
  for (const g of valid) {
    const gid = g.galleryAccess!.gallery.id;
    byGallery.set(gid, [...(byGallery.get(gid) ?? []), g]);
  }
  return [...byGallery.values()]
    .map((list) => pickCustomerAccess(list)!.galleryAccess!)
    .sort((a, b) => b.gallery.createdAt.getTime() - a.gallery.createdAt.getTime());
}

export async function listCustomerGalleries(
  customer: CustomerContext["customer"]
): Promise<PortalGallery[]> {
  return galleryCards(await customerGalleryRows(customer));
}

type AccessRow = Awaited<ReturnType<typeof customerGalleryRows>>[number];
type CardGallery = AccessRow["gallery"];

/** Cards for galleries, with the access the customer opens each one with
 *  (or, for a gallery not opened yet through a folder, the folder grant's
 *  rights: "Selection open" when it allows selecting). */
async function galleryCards(
  rows: AccessRow[],
  pending: Array<{ gallery: CardGallery; canSelect: boolean }> = []
): Promise<PortalGallery[]> {
  if (rows.length === 0 && pending.length === 0) return [];
  const allGalleries = [...rows.map((r) => r.gallery), ...pending.map((p) => p.gallery)];
  const galleryIds = allGalleries.map((g) => g.id);
  const accessIds = rows.map((r) => r.id);

  const [covers, fileCounts, linkCounts, picks] = await Promise.all([
    resolveCoverThumbs(allGalleries, { publicOnly: true }),
    prisma.file.groupBy({
      by: ["galleryId"],
      where: { galleryId: { in: galleryIds }, status: "ready", publicVisibility: "visible" },
      _count: { _all: true },
    }),
    // Sammelgalerien (#104) zählen ihre verknüpften, sichtbaren Dateien.
    prisma.galleryFileLink.groupBy({
      by: ["galleryId"],
      where: {
        galleryId: { in: galleryIds },
        file: { status: "ready", publicVisibility: "visible" },
      },
      _count: { _all: true },
    }),
    prisma.selection.groupBy({
      by: ["accessId"],
      where: {
        accessId: { in: accessIds },
        OR: [{ liked: true }, { status: "pick" }],
      },
      _count: { _all: true },
    }),
  ]);
  const files = new Map(fileCounts.map((c) => [c.galleryId, c._count._all]));
  for (const c of linkCounts) files.set(c.galleryId, (files.get(c.galleryId) ?? 0) + c._count._all);
  const picked = new Map(picks.map((c) => [c.accessId, c._count._all]));

  const card = (g: CardGallery, selection: SelectionState): PortalGallery => {
    const cover = covers.get(g.id);
    return {
      slug: g.slug,
      title: g.title,
      createdAt: g.createdAt,
      fileCount: files.get(g.id) ?? 0,
      cover: cover
        ? {
            url: `/api/v1/c/covers/${g.slug}?v=${coverVersion(cover.storageKey)}`,
            width: cover.width,
            height: cover.height,
          }
        : null,
      selection,
    };
  };
  const out = rows.map((r) => {
    const total = files.get(r.gallery.id) ?? 0;
    const selected = picked.get(r.id) ?? 0;
    let selection: SelectionState = { kind: "none" };
    if (r.finalizedAt) selection = { kind: "done", selected };
    else if (r.canSelect && selected > 0)
      selection = { kind: "progress", selected, total, limit: r.gallery.selectionLimit };
    else if (r.canSelect) selection = { kind: "open" };
    return card(r.gallery, selection);
  });
  for (const p of pending) {
    out.push(card(p.gallery, p.canSelect ? { kind: "open" } : { kind: "none" }));
  }
  return out.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

/** The cover storage key of one of the customer's galleries, or null. */
export async function customerGalleryCover(
  customer: CustomerContext["customer"],
  slug: string
): Promise<string | null> {
  const rows = await customerGalleryRows(customer, { slug, includeDerived: true });
  let g: { id: string; heroFileId: string | null } | undefined = rows[0]?.gallery;
  if (!g) {
    // Not opened yet, but inside a folder assigned to the customer.
    const gallery = await prisma.gallery.findFirst({
      where: { ...liveGalleryWhere(customer.tenantId), slug },
      select: { id: true, heroFileId: true, folderId: true },
    });
    if (!gallery?.folderId) return null;
    const scope = await folderScope(customer);
    if (!coveringFolderGrant(scope.folders, scope.grants, gallery.folderId)) return null;
    g = gallery;
  }
  return (await resolveCoverThumbs([g], { publicOnly: true })).get(g.id)?.storageKey ?? null;
}

// ---------------------------------------------------------------------------
// Folders
// ---------------------------------------------------------------------------

export interface PortalFolder {
  id: string;
  name: string;
  folderCount: number;
  galleryCount: number;
  cover: PortalGallery["cover"];
}

export interface PortalFolderView {
  folder: { id: string; name: string };
  /** From the assigned folder down to this one; the customer never sees
   *  what lies above the folder that was assigned to them. */
  path: Array<{ id: string; name: string }>;
  folders: PortalFolder[];
  galleries: PortalGallery[];
}

function liveGalleryWhere(tenantId: string) {
  const now = new Date();
  return {
    tenantId,
    status: "live",
    OR: [{ expiresAt: null }, { expiresAt: { gte: now } }],
  };
}

async function folderScope(customer: CustomerContext["customer"]) {
  const grants = await folderGrantsFor(customerGrantWhere(customer));
  const folders: FolderMap = grants.length ? await loadFolders(customer.tenantId) : new Map();
  return { grants, folders };
}

/** Live galleries per folder, for all folders below the given roots. */
async function liveGalleriesIn(tenantId: string, folderIds: Set<string>) {
  if (folderIds.size === 0) return [];
  return prisma.gallery.findMany({
    where: { ...liveGalleryWhere(tenantId), folderId: { in: [...folderIds] } },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      slug: true,
      title: true,
      createdAt: true,
      heroFileId: true,
      selectionLimit: true,
      folderId: true,
    },
  });
}

/** Folder cards: counts over the whole subtree, the newest gallery's cover,
 *  and folders without any live gallery left out (nothing to open there). */
async function folderCards(
  tenantId: string,
  folders: FolderMap,
  ids: string[]
): Promise<PortalFolder[]> {
  const subtrees = new Map(ids.map((id) => [id, subtreeIds(folders, id)]));
  const all = new Set<string>();
  for (const s of subtrees.values()) for (const id of s) all.add(id);
  const galleries = await liveGalleriesIn(tenantId, all);
  const firstPerFolder = new Map<string, (typeof galleries)[number]>();
  const cards: Array<PortalFolder & { newest?: (typeof galleries)[number] }> = [];
  for (const id of ids) {
    const sub = subtrees.get(id)!;
    const inside = galleries.filter((g) => g.folderId && sub.has(g.folderId));
    if (inside.length === 0) continue;
    const childFolders = [...folders.values()].filter(
      (f) => f.parentId === id && galleries.some((g) => g.folderId && subtreeIds(folders, f.id).has(g.folderId))
    );
    cards.push({
      id,
      name: folders.get(id)?.name ?? "",
      folderCount: childFolders.length,
      galleryCount: inside.length,
      cover: null,
      newest: inside[0],
    });
    if (inside[0]) firstPerFolder.set(id, inside[0]);
  }
  const covers = await resolveCoverThumbs([...firstPerFolder.values()], { publicOnly: true });
  return cards
    .map(({ newest, ...c }) => {
      const cover = newest ? covers.get(newest.id) : undefined;
      return {
        ...c,
        cover: cover
          ? {
              url: `/api/v1/c/covers/${newest!.slug}?v=${coverVersion(cover.storageKey)}`,
              width: cover.width,
              height: cover.height,
            }
          : null,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The folders assigned to the customer, for the portal overview. A folder
 *  that lies inside another assigned folder is reached through that one. */
export async function listCustomerFolders(
  customer: CustomerContext["customer"]
): Promise<PortalFolder[]> {
  const { grants, folders } = await folderScope(customer);
  if (grants.length === 0) return [];
  const roots = [...new Set(grants.map((g) => g.folderId))].filter((id) => folders.has(id));
  const top = roots.filter(
    (id) => !roots.some((other) => other !== id && isInSubtree(folders, id, other))
  );
  return folderCards(customer.tenantId, folders, top);
}

/** One folder as the customer sees it, or null if it is not theirs. */
export async function customerFolderView(
  customer: CustomerContext["customer"],
  folderId: string
): Promise<PortalFolderView | null> {
  const { grants, folders } = await folderScope(customer);
  const node = folders.get(folderId);
  if (!node) return null;
  const grant = coveringFolderGrant(folders, grants, folderId);
  if (!grant) return null;
  // Breadcrumb from the highest assigned folder above, so a customer with
  // the parent and a child assigned sees one continuous path.
  const roots = grants
    .map((g) => pathFromRoot(folders, g.folderId, folderId))
    .filter((p): p is NonNullable<typeof p> => !!p)
    .sort((a, b) => b.length - a.length);
  const path = roots[0]!.map((f) => ({ id: f.id, name: f.name }));

  const childIds = [...folders.values()].filter((f) => f.parentId === folderId).map((f) => f.id);
  const [subfolders, here] = await Promise.all([
    folderCards(customer.tenantId, folders, childIds),
    liveGalleriesIn(customer.tenantId, new Set([folderId])),
  ]);

  // Galleries the customer already has an access for (directly or opened
  // before through the folder) show that access's selection.
  const rows = (
    await customerGalleryRows(customer, {
      galleryIds: here.map((g) => g.id),
      includeDerived: true,
    })
  );
  const withAccess = new Set(rows.map((r) => r.gallery.id));
  const pending = here
    .filter((g) => !withAccess.has(g.id))
    .map((g) => ({
      gallery: g,
      canSelect: coveringFolderGrant(folders, grants, g.folderId)?.canSelect ?? false,
    }));
  return {
    folder: { id: node.id, name: node.name },
    path,
    folders: subfolders,
    galleries: await galleryCards(rows, pending),
  };
}

/** Short hash of the storage key: a new cover gets a new URL. */
function coverVersion(key: string): string {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}
