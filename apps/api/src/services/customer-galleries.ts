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
async function customerGalleryRows(customer: CustomerContext["customer"], slug?: string) {
  const now = new Date();
  const grants = await prisma.customerGrant.findMany({
    where: {
      ...customerGrantWhere(customer),
      galleryAccess: {
        OR: [{ expiresAt: null }, { expiresAt: { gte: now } }],
        gallery: {
          tenantId: customer.tenantId,
          status: "live",
          OR: [{ expiresAt: null }, { expiresAt: { gte: now } }],
          ...(slug ? { slug } : {}),
        },
      },
    },
    select: {
      customerId: true,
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
            },
          },
        },
      },
    },
  });
  // One entry per gallery, the access the customer would open it with.
  const byGallery = new Map<string, typeof grants>();
  for (const g of grants) {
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
  const rows = await customerGalleryRows(customer);
  if (rows.length === 0) return [];
  const galleryIds = rows.map((r) => r.gallery.id);
  const accessIds = rows.map((r) => r.id);

  const [covers, fileCounts, picks] = await Promise.all([
    resolveCoverThumbs(rows.map((r) => r.gallery), { publicOnly: true }),
    prisma.file.groupBy({
      by: ["galleryId"],
      where: { galleryId: { in: galleryIds }, status: "ready", publicVisibility: "visible" },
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
  const picked = new Map(picks.map((c) => [c.accessId, c._count._all]));

  return rows.map((r) => {
    const total = files.get(r.gallery.id) ?? 0;
    const selected = picked.get(r.id) ?? 0;
    let selection: SelectionState = { kind: "none" };
    if (r.finalizedAt) selection = { kind: "done", selected };
    else if (r.canSelect && selected > 0)
      selection = { kind: "progress", selected, total, limit: r.gallery.selectionLimit };
    else if (r.canSelect) selection = { kind: "open" };
    const cover = covers.get(r.gallery.id);
    return {
      slug: r.gallery.slug,
      title: r.gallery.title,
      createdAt: r.gallery.createdAt,
      fileCount: total,
      cover: cover
        ? {
            url: `/api/v1/c/covers/${r.gallery.slug}?v=${coverVersion(cover.storageKey)}`,
            width: cover.width,
            height: cover.height,
          }
        : null,
      selection,
    };
  });
}

/** The cover storage key of one of the customer's galleries, or null. */
export async function customerGalleryCover(
  customer: CustomerContext["customer"],
  slug: string
): Promise<string | null> {
  const rows = await customerGalleryRows(customer, slug);
  const g = rows[0]?.gallery;
  if (!g) return null;
  return (await resolveCoverThumbs([g], { publicOnly: true })).get(g.id)?.storageKey ?? null;
}

/** Short hash of the storage key: a new cover gets a new URL. */
function coverVersion(key: string): string {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}
