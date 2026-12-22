/**
 * Lumio API — Gallery Routes
 *
 * Studio-seitig (mit Auth):
 *   GET    /galleries              — Liste eigener Galerien
 *   POST   /galleries              — neue Galerie
 *   GET    /galleries/:id          — Details
 *   PATCH  /galleries/:id          — Einstellungen ändern
 *   DELETE /galleries/:id          — Galerie löschen
 *
 * Kunden-seitig (öffentlich, optional mit Access-Token):
 *   GET    /g/:slug                — öffentliche Galerie-Daten
 *   POST   /g/:slug/unlock         — Passwort eingeben
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { photoMetaFromExif } from "../lib/photo-meta.js";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { randomBytes, createHash } from "node:crypto";

import { prisma } from "../db.js";
import { contentDisposition } from "../lib/filename.js";
import { config } from "../config.js";
import { generateGallerySlug } from "../services/ids.js";
import { validateGallerySlugFormat, GALLERY_SLUG_MAX_LENGTH } from "../services/slugs.js";
import { resolveGalleryBySlug } from "../services/gallery-lookup.js";
import { resolveCoverThumbs } from "../services/gallery-covers.js";
import { presignGet, presignPut, getObjectStream } from "../services/storage.js";
import { setServedFileHeaders } from "../services/served-content-type.js";
import { verifyPassword, hashPassword } from "../services/auth.js";
import { isStudioArchived } from "../services/studio-archive.js";
import { isTenantPubliclyVisible } from "../services/tenant.js";
import { enqueue, Queues } from "../services/queue.js";
import { enqueueGalleryStorageCleanup } from "../services/storage-cleanup.js";
import {
  isTenantBranding,
  resolveGalleryBranding,
  resolvePageFaviconUrl,
} from "../services/branding.js";
import { logEvent } from "../services/audit.js";
import {
  customerGalleryAccess,
  customerStillHasAccess,
} from "../services/customer-auth.js";
import { checkHeaderAssets, checkHeaderAssetUpload } from "../services/header-assets.js";
import {
  checkActiveGalleriesLimit,
  checkFeatureAvailable,
  checkGalleryReactivation,
  withPlanLimit,
} from "../services/usage.js";
import { publishEvent } from "../services/webhooks.js";
import { galleriesShowingFiles, invalidateZipCacheForGallery } from "../services/zip-cache.js";
import { galleryAccessWhere, canAccessGallery, canDeleteGallery } from "../lib/gallery-access.js";
import { galleryAssetPrefix, isGalleryAssetRef, servableGalleryAsset } from "../lib/gallery-asset-key.js";
import {
  createVisitorToken,
  heroPreviewSignature,
  isHeroPreviewSignature,
  passwordFingerprint,
  verifyVisitorToken,
  visitorCookieName,
} from "../services/visitor.js";
import { shouldExposeFilename } from "../services/customerLabel.js";
import {
  downloadVariantRefusal,
  parseDownloadVariant,
  resolveDownloadFlags,
} from "../services/download-policy.js";
import { FILE_ORDER_BY } from "../services/file-order.js";
import {
  applyCollectionOrder,
  collectionOrder,
  galleryFilesWhere,
  isCollection,
  visitorFileWhere,
  visitorFilesWhere,
} from "../lib/gallery-files.js";
import { expandTagIds } from "../services/tag-tree.js";

// Header assets a gallery accepts, declared type -> key extension.
const GALLERY_IMAGE_EXT = new Map([
  ["image/jpeg", "jpg"],
  ["image/jpg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
  ["image/avif", "avif"],
  ["image/heic", "heic"],
  ["image/heif", "heif"],
  ["image/tiff", "tiff"],
  ["image/bmp", "bmp"],
  ["image/x-icon", "ico"],
  ["image/vnd.microsoft.icon", "ico"],
  ["image/svg+xml", "svg"],
]);
const GALLERY_AUDIO_EXT = new Map([
  ["audio/mpeg", "mp3"],
  ["audio/mp3", "mp3"],
  ["audio/mp4", "m4a"],
  ["audio/x-m4a", "m4a"],
  ["audio/aac", "aac"],
  ["audio/x-aac", "aac"],
  ["audio/vnd.dlna.adts", "aac"], // .aac in Chrome/Edge on Windows
  ["audio/ogg", "ogg"],
  ["audio/opus", "opus"],
  ["audio/webm", "webm"],
  ["audio/wav", "wav"],
  ["audio/x-wav", "wav"],
  ["audio/wave", "wav"],
  ["audio/vnd.wave", "wav"],
  ["audio/flac", "flac"],
  ["audio/x-flac", "flac"],
  ["audio/aiff", "aiff"],
  ["audio/x-aiff", "aiff"],
]);

// ---------------------------------------------------------------------------
// Customer-Download: Variant-Auflösung (geteilt)
// ---------------------------------------------------------------------------
type DownloadTarget =
  | {
      ok: true;
      storageKey: string;
      filename: string;
      bytes: bigint | null;
    }
  | { ok: false; status: number; error: string };

// Löst aus File + Variant den konkreten Storage-Key, Dateinamen und
// Content-Type auf. Geteilt zwischen dem (redirect-)Download-Endpoint und
// dem (stream-)Blob-Endpoint, damit die Rendition-Auswahl nur an EINER
// Stelle lebt. Die Permission-Checks (Visitor, downloadEnabled, canDownload,
// originals) bleiben in den jeweiligen Routen.
function resolveDownloadTarget(
  file: {
    kind: string;
    storageKey: string;
    originalFilename: string;
    mimeType: string;
    sizeBytes: bigint | null;
    renditions: { kind: string; storageKey: string; format: string }[];
  },
  variant: "original" | "web",
  originalsEnabled: boolean
): DownloadTarget {
  if (variant === "original") {
    return {
      ok: true,
      storageKey: file.storageKey,
      filename: file.originalFilename,
      bytes: file.sizeBytes,
    };
  }

  // variant === "web"
  const dotIdx = file.originalFilename.lastIndexOf(".");
  const stem =
    dotIdx > 0 ? file.originalFilename.slice(0, dotIdx) : file.originalFilename;

  if (file.kind === "video") {
    // Videos: video_mp4-Rendition. Wenn (noch) keine existiert (Altbestand),
    // gibt's keine Web-Version — kein impliziter Fallback aufs Original,
    // weil das Original viel größer ist als der Kunde erwartet.
    const mp4 = file.renditions.find((r) => r.kind === "video_mp4");
    if (!mp4) {
      return { ok: false, status: 404, error: "web_rendition_unavailable" };
    }
    return {
      ok: true,
      storageKey: mp4.storageKey,
      filename: `${stem}_web.mp4`,
      bytes: null,
    };
  }

  // Bilder: web_jpeg bevorzugt, web (webp) als Fallback für Altbestand.
  // Kunden öffnen JPEG überall, webp nur in modernen Browsern/macOS Preview.
  const webJpeg = file.renditions.find((r) => r.kind === "web_jpeg");
  const webWebp = file.renditions.find((r) => r.kind === "web");
  const chosen = webJpeg ?? webWebp;
  if (!chosen) {
    if (originalsEnabled) {
      // implizit auf Original umschalten, kein Fehler
      return {
        ok: true,
        storageKey: file.storageKey,
        filename: file.originalFilename,
        bytes: file.sizeBytes,
      };
    }
    return { ok: false, status: 404, error: "web_rendition_unavailable" };
  }
  const ext = chosen.format === "jpg" ? "jpg" : "webp";
  return {
    ok: true,
    storageKey: chosen.storageKey,
    filename: `${stem}_web.${ext}`,
    bytes: null,
  };
}

const createGallerySchema = z.object({
  title: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  mode: z.enum(["collaboration", "presentation"]).optional(),
  brandingId: z.string().uuid().nullable().optional(),
  downloadEnabled: z.boolean().optional(),
  downloadOriginalsEnabled: z.boolean().optional(),
  downloadWebEnabled: z.boolean().optional(),
  watermarkEnabled: z.boolean().optional(),
  commentsEnabled: z.boolean().optional(),
  ratingsEnabled: z.boolean().optional(),
  customerTagFilterEnabled: z.boolean().optional(),
  // Bild-Bezeichnung in der Kundengalerie. Siehe Gallery-Model.
  customerLabelMode: z.enum(["hidden", "filename", "index"]).optional(),
  customerLabelToggleEnabled: z.boolean().optional(),
  publicAccess: z.boolean().optional(),
  selectionLimit: z.number().int().positive().optional(),
  selectionReopenAllowed: z.boolean().optional(),
  expiresAt: z.string().datetime().optional(),
  // Optional: Template übernehmen. Explizit gesetzte Felder im Request
  // gewinnen über die Template-Werte.
  templateId: z.string().uuid().optional(),
  // Ordner im Studio (#73). null = oberste Ebene.
  folderId: z.string().uuid().nullable().optional(),
  // Sammelgalerie (#104): verweist auf Dateien anderer Galerien. Nur beim
  // Anlegen setzbar.
  kind: z.enum(["standard", "collection"]).optional(),
});

const HEX_RGB = /^#[0-9a-fA-F]{6}$/;
const HEX_RGBA = /^#[0-9a-fA-F]{8}$/;
const HEX_RGB_OR_RGBA = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

const updateGallerySchema = createGallerySchema.omit({ kind: true }).partial().extend({
  status: z.enum(["draft", "live", "archived"]).optional(),
  // Custom gallery slug (the /g/<slug> path segment). Max length matches
  // GALLERY_SLUG_MAX_LENGTH so the schema fails fast on oversized input;
  // format/reserved-word/uniqueness checks still happen in the route
  // handler via validateGallerySlugFormat, same pattern as the tenant
  // slug in routes/settings.ts.
  slug: z.string().max(GALLERY_SLUG_MAX_LENGTH).optional(),
  // Nullable only on update, where null means "remove the expiry date".
  // The update mapping below has always written `body.expiresAt ? … : null`,
  // so clearing was the intended behaviour; the schema inherited from
  // createGallerySchema just never allowed null through, which made an expiry
  // date impossible to remove once set. Left non-nullable on create, where
  // null and omitted would mean the same thing anyway.
  expiresAt: z.string().datetime().nullable().optional(),
  // Nullable on update for the same reason: the studio's settings tab
  // clears the description with null, so the client header and the
  // og:description fall back to nothing instead of an empty string.
  description: z.string().max(2000).nullable().optional(),
  // Passwortschutz: String = setzen, null = entfernen, weglassen =
  // unverändert. Wird serverseitig gehasht.
  password: z.string().min(1).max(200).nullable().optional(),
  // Header-Customization. Alle nullable, damit das Studio Felder
  // wieder leeren kann (null = "wieder Default").
  heroFileId: z.string().uuid().nullable().optional(),
  heroUrl: z.string().max(500).nullable().optional(),
  heroOverlayColor: z
    .string()
    .regex(HEX_RGBA, "must be #RRGGBBAA")
    .nullable()
    .optional(),
  heroOverlayBlur: z.number().int().min(0).max(40).nullable().optional(),
  heroBackgroundColor: z
    .string()
    .regex(HEX_RGB, "must be #RRGGBB")
    .nullable()
    .optional(),
  eventLogoUrl: z.string().max(500).nullable().optional(),
  eventLogoSize: z.enum(["small", "medium", "large"]).optional(),
  welcomeMarkdown: z.string().max(20_000).nullable().optional(),
  heroLayout: z
    .enum(["minimal", "splash", "side_by_side", "centered"])
    .optional(),
  fontHeading: z.string().max(40).nullable().optional(),
  fontBody: z.string().max(40).nullable().optional(),
  gridLayout: z.enum(["justified", "equal"]).optional(),
  slideshowTransition: z
    .enum(["fade", "slide", "kenburns"])
    .optional(),
  slideshowAudioUrl: z.string().max(500).nullable().optional(),
  footerMarkdown: z.string().max(20_000).nullable().optional(),
  // Per-Galerie Print-Shop-Sichtbarkeit. true = sichtbar, false =
  // unterdrueckt, null = uebernimmt Tenant-Default. Tenant kann eine
  // Familien-Galerie ausnehmen, eine Hochzeitsgalerie aber den
  // Endkunden-Bestellflow zeigen.
  printShopEnabled: z.boolean().nullable().optional(),
  colorBackground: z
    .string()
    .regex(HEX_RGB, "must be #RRGGBB")
    .nullable()
    .optional(),
  colorAccent: z
    .string()
    .regex(HEX_RGB, "must be #RRGGBB")
    .nullable()
    .optional(),
});

const unlockSchema = z.object({
  password: z.string().min(1).max(200).optional(),
  token: z.string().min(1).max(200).optional(),
});

/**
 * Lädt aus dem Visitor-Cookie der Galerie die Galerie-Id und (falls geliefert)
 * den Access-Token. Gibt null zurück, wenn der Visitor nicht freigeschaltet ist.
 *
 * Wir können hier nicht über den Slug auflösen, ohne erst die Galerie zu
 * fetchen, weil das Cookie an die galleryId gebunden ist. Caller muss also
 * den Slug → galleryId schon haben (z.B. aus dem Pfad-Param).
 */

/** Prüft, ob das Cookie gegen das aktuell geforderte Passwort
 *  freigeschaltet wurde. Kein Passwort gefordert → immer ok. */
function cookiePasswordOk(
  requiredHash: string | null | undefined,
  claims: { pwfp?: string | null }
): boolean {
  if (!requiredHash) return true;
  return claims.pwfp === passwordFingerprint(requiredHash);
}

export async function loadVisitor(
  req: FastifyRequest & { params: { slug: string } }
): Promise<{ galleryId: string; accessId: string | null } | null> {
  // Wir holen die Galerie über den Slug, damit wir wissen, welches
  // Cookie zu prüfen ist.
  const gallery = await resolveGalleryBySlug(req, req.params.slug, {
    select: {
      id: true,
      tenantId: true,
      status: true,
      expiresAt: true,
      passwordHash: true,
      publicAccess: true,
      tenant: { select: { status: true } },
    },
  });
  if (!gallery || gallery.status !== "live") return null;
  // Studio nicht mehr oeffentlich (suspended / archived / Loeschantrag)
  // → alle Endkunden-Routen die ueber loadVisitor gehen (Files, ZIP,
  // Proofing, HLS, Print-Shop) sind damit ebenfalls dicht.
  if (!isTenantPubliclyVisible(gallery.tenant.status)) return null;
  if (gallery.expiresAt && gallery.expiresAt < new Date()) return null;
  if (await isStudioArchived(gallery.tenantId)) return null;

  const cookieName = visitorCookieName(gallery.id);
  const cookie = req.cookies?.[cookieName];
  if (!cookie) {
    // Ohne Cookie nur rein, wenn die Galerie öffentlich UND passwortlos
    // ist (anonymes Browsen, Picdrop-Style). Sonst braucht es einen
    // gültigen Freigabe-Link.
    if (gallery.publicAccess && !gallery.passwordHash) {
      return { galleryId: gallery.id, accessId: null };
    }
    return null;
  }

  const claims = verifyVisitorToken(cookie);
  if (!claims || claims.gid !== gallery.id) return null;

  // Kam der Besucher über einen Freigabe-Link (claims.aid)?
  if (claims.aid) {
    const access = await prisma.galleryAccess.findUnique({
      where: { id: claims.aid },
      select: { expiresAt: true, galleryId: true, passwordHash: true },
    });
    const linkValid =
      access &&
      access.galleryId === gallery.id &&
      (access.expiresAt === null || access.expiresAt >= new Date());
    if (!linkValid) {
      // Link ungültig/abgelaufen: öffentliche, passwortlose Galerie
      // erlaubt weiter anonymes Browsen, sonst gesperrt.
      if (gallery.publicAccess && !gallery.passwordHash) {
        return { galleryId: gallery.id, accessId: null };
      }
      return null;
    }
    // Token-Inhaber: das Galerie-Passwort gilt NICHT — der Link ist
    // bereits der Ausweis. Nur ein eigenes Link-Passwort muss (falls
    // gesetzt) gegen den aktuellen Stand freigeschaltet sein.
    if (!cookiePasswordOk(access.passwordHash, claims)) return null;
    // Opened through the customer portal: only while the customer still
    // has this access and is signed in (#100).
    if (claims.cus && !(await customerStillHasAccess(req, claims.cus, claims.aid))) {
      return gallery.publicAccess && !gallery.passwordHash
        ? { galleryId: gallery.id, accessId: null }
        : null;
    }
    return { galleryId: gallery.id, accessId: claims.aid };
  }

  // Anonymes Cookie (kein Link): Galerie-Passwort und publicAccess gelten.
  if (!cookiePasswordOk(gallery.passwordHash, claims)) return null;
  if (!gallery.publicAccess) return null;
  return { galleryId: gallery.id, accessId: null };
}

/** Whether the request comes from a signed-in studio user who may open the
 *  gallery in the studio. */
async function studioCanOpen(
  req: FastifyRequest,
  gallery: { id: string; tenantId: string }
): Promise<boolean> {
  if (req.session?.user.tenantId !== gallery.tenantId) return false;
  const own = await prisma.gallery.findFirst({
    where: { id: gallery.id, tenantId: gallery.tenantId, ...galleryAccessWhere(req.session) },
    select: { id: true },
  });
  return own !== null;
}

/** What GET /g/:slug answers for a locked gallery instead of its settings:
 *  the unlock screen does not use them. */
const LOCKED_GALLERY_SETTINGS = {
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
};

/** Parst ein ISO-Datum oder gibt undefined zurück bei Invalid-Date.
 *  Wird für die optionalen ?since/?until-Filter-Parameter benutzt. */
function safeDate(s: string): Date | undefined {
  const d = new Date(s);
  return isNaN(d.getTime()) ? undefined : d;
}

/** A gallery row for the response: whether a password is set, never its hash. */
function withoutPasswordHash<T extends { passwordHash: string | null }>(gallery: T) {
  const { passwordHash, ...rest } = gallery;
  return { ...rest, hasPassword: !!passwordHash };
}

export async function registerGalleryRoutes(app: FastifyInstance) {
  // -------------------------------------------------------------------------
  // GET /galleries — Liste eigener Galerien
  // -------------------------------------------------------------------------
  // Optionale Filter — alle als Query-Params, alle AND-verknüpft:
  //   ?tag=<uuid>[,<uuid>...]   → Galerien, die JEDEN Tag tragen (AND)
  //   ?mode=collaboration|presentation
  //   ?status=draft|live|archived
  //   ?since=<ISO>              → updatedAt >= since
  //   ?until=<ISO>              → updatedAt <= until
  //   ?folder=<uuid>|none       → Galerien direkt in diesem Ordner bzw.
  //                                ohne Ordner (#73)
  //
  // Filter-Macros (gespeicherte Filter-Sets) leben unter /collections/:id/galleries
  // und nutzen die gleiche Logik server-seitig. Frontend kann ad-hoc-
  // Filter über die Query-Params senden, BEVOR der User die Filter
  // optional als Smart Collection speichert.
  app.get<{
    Querystring: {
      tag?: string;
      mode?: string;
      status?: string;
      since?: string;
      until?: string;
      folder?: string;
    };
  }>(
    "/galleries",
    async (req) => {
      const s = req.requireAuth();
      const tagFilterIds = (req.query.tag ?? "")
        .split(",")
        .map((t) => t.trim())
        .filter((t) => /^[0-9a-f-]{36}$/i.test(t));

      // mode/status: enum-Validierung — alles andere wird ignoriert
      // (statt zu 400 zu werfen) damit alte Bookmarks mit kaputten
      // Query-Params nicht abstürzen.
      const validModes = ["collaboration", "presentation"];
      const validStatuses = ["draft", "live", "archived"];
      const modeFilter =
        req.query.mode && validModes.includes(req.query.mode)
          ? req.query.mode
          : undefined;
      const statusFilter =
        req.query.status && validStatuses.includes(req.query.status)
          ? req.query.status
          : undefined;

      // Datum-Range: invalides ISO → ignorieren (s.o.).
      const since = req.query.since ? safeDate(req.query.since) : undefined;
      const until = req.query.until ? safeDate(req.query.until) : undefined;

      // Ordner: "none" = ohne Ordner, UUID = direkt in diesem Ordner.
      // Alles andere wird wie bei mode/status ignoriert.
      const folderParam = req.query.folder;
      const folderFilter =
        folderParam === "none"
          ? { folderId: null }
          : folderParam && /^[0-9a-f-]{36}$/i.test(folderParam)
          ? { folderId: folderParam }
          : {};

      // Ein Eltern-Tag schließt seine Unter-Tags ein (#73).
      const tagExpansion = await expandTagIds(req.tenantId, tagFilterIds);

      const galleries = await prisma.gallery.findMany({
        where: {
          tenantId: req.tenantId,
          ...galleryAccessWhere(s),
          ...(modeFilter ? { mode: modeFilter } : {}),
          ...(statusFilter ? { status: statusFilter } : {}),
          ...folderFilter,
          ...(since || until
            ? {
                updatedAt: {
                  ...(since ? { gte: since } : {}),
                  ...(until ? { lte: until } : {}),
                },
              }
            : {}),
          // AND-Semantik: für jeden geforderten Tag muss ein GalleryTag
          // existieren. Prisma's "AND: [...]" + "some" baut genau das.
          ...(tagFilterIds.length > 0
            ? {
                AND: tagFilterIds.map((tagId) => ({
                  tags: {
                    some: {
                      tagId: { in: tagExpansion.get(tagId) ?? [tagId] },
                    },
                  },
                })),
              }
            : {}),
        },
        orderBy: { updatedAt: "desc" },
        select: {
          id: true,
          slug: true,
          title: true,
          description: true,
          mode: true,
          status: true,
          downloadEnabled: true,
          watermarkEnabled: true,
          heroFileId: true,
          createdAt: true,
          updatedAt: true,
          ownerId: true,
          folderId: true,
          kind: true,
          _count: { select: { files: true, fileLinks: true } },
          tags: {
            select: {
              tag: {
                select: { id: true, name: true, color: true },
              },
            },
          },
        },
      });

      const ids = galleries.map((g) => g.id);

      // --- Cover-Thumbnails (Batch) -----------------------------------------
      // Pro Galerie ein Thumbnail: bevorzugt das gesetzte Hero-File, sonst
      // das erste Bild (nach sortIndex), siehe services/gallery-covers.ts.
      // Die URLs signieren wir parallel.
      const coverKeyByGallery = await resolveCoverThumbs(galleries);
      const coverUrlByGallery = new Map<string, string>();
      await Promise.all(
        Array.from(coverKeyByGallery.entries()).map(async ([gid, cover]) => {
          coverUrlByGallery.set(gid, await presignGet({ key: cover.storageKey }));
        })
      );

      // --- Stats (Batch) ----------------------------------------------------
      // Besuche = share.unlock-Events pro Galerie. Auswahl/Likes = Selections
      // über die Gallery-Accesses. Beides in je einer Query, ohne N+1.
      const visitsByGallery = new Map<string, number>();
      const selectedByGallery = new Map<string, number>();
      const likesByGallery = new Map<string, number>();
      if (ids.length > 0) {
        const visitRows = await prisma.event.groupBy({
          by: ["targetId"],
          where: {
            tenantId: req.tenantId,
            action: "share.unlock",
            targetType: "gallery",
            targetId: { in: ids },
          },
          _count: { _all: true },
        });
        for (const v of visitRows) {
          if (v.targetId) visitsByGallery.set(v.targetId, v._count._all);
        }

        const selRows = await prisma.$queryRaw<
          Array<{ gid: string; selected: number; liked: number }>
        >`
          SELECT ga."galleryId" AS gid,
                 COUNT(s.id)::int AS selected,
                 COUNT(s.id) FILTER (WHERE s.liked)::int AS liked
          FROM selections s
          JOIN gallery_access ga ON ga.id = s."accessId"
          WHERE ga."galleryId" = ANY(${ids}::uuid[])
          GROUP BY ga."galleryId"
        `;
        for (const row of selRows) {
          selectedByGallery.set(row.gid, Number(row.selected));
          likesByGallery.set(row.gid, Number(row.liked));
        }
      }

      return {
        galleries: galleries.map((g) => ({
          id: g.id,
          slug: g.slug,
          title: g.title,
          description: g.description,
          mode: g.mode,
          status: g.status,
          downloadEnabled: g.downloadEnabled,
          watermarkEnabled: g.watermarkEnabled,
          createdAt: g.createdAt,
          updatedAt: g.updatedAt,
          fileCount: g._count.files + g._count.fileLinks,
          kind: g.kind,
          folderId: g.folderId,
          canDelete: canDeleteGallery(s),
          tags: g.tags.map((gt) => gt.tag),
          coverThumbUrl: coverUrlByGallery.get(g.id) ?? null,
          stats: {
            visits: visitsByGallery.get(g.id) ?? 0,
            likes: likesByGallery.get(g.id) ?? 0,
            selected: selectedByGallery.get(g.id) ?? 0,
          },
        })),
      };
    }
  );

  // -------------------------------------------------------------------------
  // POST /galleries — neue Galerie anlegen
  // -------------------------------------------------------------------------
  app.post("/galleries", async (req, reply) => {
    const s = req.requireAuth();
    const body = createGallerySchema.parse(req.body);

    // Template laden, falls angegeben — und prüfen dass es dem Tenant gehört.
    let template: Awaited<ReturnType<typeof prisma.galleryTemplate.findFirst>> =
      null;
    if (body.templateId) {
      template = await prisma.galleryTemplate.findFirst({
        where: { id: body.templateId, tenantId: req.tenantId },
      });
      if (!template) {
        return reply.status(400).send({ error: "bad_template" });
      }
    }

    // Ordner muss zum Studio gehören (#73).
    if (body.folderId) {
      const folder = await prisma.galleryFolder.findFirst({
        where: { id: body.folderId, tenantId: req.tenantId },
        select: { id: true },
      });
      if (!folder) {
        return reply
          .status(404)
          .send({ error: "folder_not_found", message: "Folder not found." });
      }
    }

    // Effektive Werte: explizit im Request → Template → Lumio-Defaults
    const eff = {
      mode: body.mode ?? template?.mode ?? "collaboration",
      description:
        body.description ?? template?.defaultDescription ?? null,
      brandingId: body.brandingId !== undefined
        ? body.brandingId
        : template?.brandingId ?? null,
      downloadEnabled:
        body.downloadEnabled ?? template?.downloadEnabled ?? true,
      downloadOriginalsEnabled:
        body.downloadOriginalsEnabled ?? template?.downloadOriginalsEnabled ?? true,
      downloadWebEnabled:
        body.downloadWebEnabled ?? template?.downloadWebEnabled ?? true,
      watermarkEnabled:
        body.watermarkEnabled ?? template?.watermarkEnabled ?? false,
      commentsEnabled:
        body.commentsEnabled ?? template?.commentsEnabled ?? true,
      ratingsEnabled:
        body.ratingsEnabled ?? template?.ratingsEnabled ?? true,
      customerLabelMode:
        body.customerLabelMode ?? template?.customerLabelMode ?? "hidden",
      customerLabelToggleEnabled:
        body.customerLabelToggleEnabled ??
        template?.customerLabelToggleEnabled ??
        true,
      expiresAt: body.expiresAt
        ? new Date(body.expiresAt)
        : template?.defaultExpiryDays
        ? new Date(
            Date.now() + template.defaultExpiryDays * 24 * 3600 * 1000
          )
        : null,
    };

    // The branding (explicit or from the template) must be one of this
    // studio's own profiles; the public gallery shows whatever it names.
    if (!(await isTenantBranding(req.tenantId, eff.brandingId))) {
      return reply.status(400).send({ error: "bad_branding" });
    }

    // Downloads on with neither version would leave clients a button that
    // only ever answers 403.
    if (!resolveDownloadFlags(eff, {}).ok) {
      return reply.status(400).send({ error: "download_variant_required" });
    }

    // Slugs are unique per tenant (@@unique([tenantId, slug])); the share link
    // does not carry the tenant in its path, the host does. Retry a few times
    // on a collision within this tenant.
    let slug = generateGallerySlug();
    for (let attempt = 0; attempt < 5; attempt++) {
      const exists = await prisma.gallery.findUnique({
        where: { tenantId_slug: { tenantId: req.tenantId, slug } },
        select: { id: true },
      });
      if (!exists) break;
      slug = generateGallerySlug();
      if (attempt === 4) {
        return reply
          .status(500)
          .send({ error: "slug_collision", message: "could not generate slug" });
      }
    }

    const created = await withPlanLimit(
      req.tenantId,
      async (db) => {
        const check = await checkActiveGalleriesLimit(req.tenantId, db);
        // The watermark may come from a template that is older than the plan.
        return check.ok && eff.watermarkEnabled
          ? checkFeatureAvailable(req.tenantId, "watermark", db)
          : check;
      },
      (db) =>
        db.gallery.create({
          data: {
            tenantId: req.tenantId,
            ownerId: s.user.id,
            slug,
            title: body.title,
            description: eff.description,
            mode: eff.mode,
            brandingId: eff.brandingId,
            downloadEnabled: eff.downloadEnabled,
            downloadOriginalsEnabled: eff.downloadOriginalsEnabled,
            downloadWebEnabled: eff.downloadWebEnabled,
            watermarkEnabled: eff.watermarkEnabled,
            commentsEnabled: eff.commentsEnabled,
            ratingsEnabled: eff.ratingsEnabled,
            customerLabelMode: eff.customerLabelMode,
            customerLabelToggleEnabled: eff.customerLabelToggleEnabled,
            selectionLimit: body.selectionLimit ?? null,
            expiresAt: eff.expiresAt,
            folderId: body.folderId ?? null,
            kind: body.kind ?? "standard",
          },
        })
    );
    if (!created.ok) return reply.status(402).send(created);
    const gallery = created.value;

    await logEvent({
      tenantId: req.tenantId,
      actorType: "user",
      actorId: s.user.id,
      action: "gallery.create",
      targetType: "gallery",
      targetId: gallery.id,
      payload: { slug, title: body.title },
      ipAddress: req.ip,
    });

    await publishEvent({
      tenantId: req.tenantId,
      eventType: "gallery.created",
      payload: {
        galleryId: gallery.id,
        slug,
        title: body.title,
        mode: gallery.mode,
        ownerId: s.user.id,
      },
    });

    return reply.status(201).send({ gallery: withoutPasswordHash(gallery) });
  });

  // Felder einer Datei in der Studio-Detailansicht. Für Sammelgalerien
  // (#104) zusätzlich die Quellgalerie, für Standard-Galerien die Zahl der
  // Sammelgalerien, die auf die Datei verweisen (Hinweis im Studio).
  const STUDIO_FILE_SELECT = {
    id: true,
    // Quellgalerie (für Sammelgalerien) und Zahl der Sammelgalerien,
    // die auf die Datei verweisen (#104).
    gallery: { select: { id: true, title: true } },
    _count: { select: { collectionLinks: true } },
    originalFilename: true,
    mimeType: true,
    sizeBytes: true,
    kind: true,
    status: true,
    errorMessage: true,
    width: true,
    height: true,
    pageCount: true,
    sortIndex: true,
    sectionId: true,
    createdAt: true,
    // Original-Key für Video-Fallback (s.u.): wenn keine
    // video_mp4-Rendition existiert (z.B. Altbestand oder
    // kompaktes Quellvideo), spielt das Studio das Original.
    storageKey: true,
    // Upload-Link-Metadaten — Studio kann pending-Files filtern
    // und markieren, woher sie kommen.
    uploadedVia: true,
    uploadLinkId: true,
    publicVisibility: true,
    rejectedAt: true,
    rejectedReason: true,
    // Kameradaten für den Metadaten-Filter (#91).
    exif: true,
    renditions: {
      select: {
        kind: true,
        storageKey: true,
        format: true,
        page: true,
        metadata: true,
      },
    },
    tags: {
      select: {
        tag: { select: { id: true, name: true, color: true } },
      },
    },
  } satisfies Prisma.FileSelect;

  // -------------------------------------------------------------------------
  // GET /galleries/:id — Details inkl. Files
  // -------------------------------------------------------------------------
  app.get<{ Params: { id: string } }>(
    "/galleries/:id",
    async (req, reply) => {
      const s = req.requireAuth();
      const gallery = await prisma.gallery.findFirst({
        where: {
          id: req.params.id,
          tenantId: req.tenantId,
          ...galleryAccessWhere(s),
        },
        include: {
          files: {
            orderBy: FILE_ORDER_BY,
            select: STUDIO_FILE_SELECT,
          },
          tags: {
            select: {
              tag: { select: { id: true, name: true, color: true } },
            },
          },
          _count: { select: { files: true } },
        },
      });
      if (!gallery) {
        return reply.status(404).send({ error: "not_found" });
      }

      // Sammelgalerie (#104): keine eigenen Dateien, sondern Verweise –
      // in der Reihenfolge der Verknüpfungen.
      const sourceFiles = isCollection(gallery)
        ? applyCollectionOrder(
            await prisma.file.findMany({
              where: { collectionLinks: { some: { galleryId: gallery.id } } },
              select: STUDIO_FILE_SELECT,
            }),
            await collectionOrder(gallery.id)
          )
        : gallery.files;

      // BigInt → number + thumbUrl + webUrl optional auflösen.
      // webUrl wird gebraucht für die Annotation-Detail-Ansicht im
      // Proofing-Tab — höhere Auflösung als der Thumb, ohne dass wir
      // ein Original ausliefern müssen.
      const files = await Promise.all(
        sourceFiles.map(async (f) => {
          const thumb = f.renditions.find(
            (r) => r.kind === "thumb" && r.page === 0
          );
          const web = f.renditions.find(
            (r) => r.kind === "web" && r.page === 0
          );
          const preview = f.renditions.find(
            (r) => r.kind === "preview" && r.page === 0
          );
          const thumbUrl = thumb
            ? await presignGet({ key: thumb.storageKey })
            : null;
          const webUrl = web
            ? await presignGet({ key: web.storageKey })
            : preview
            ? await presignGet({ key: preview.storageKey })
            : null;

          // Video-Playback im Proofing-Detail: die standalone video_mp4-
          // Rendition direkt presignen (nativ in allen Browsern abspielbar).
          // Kein HLS — die HLS-Route ist visitor-gebunden und im Studio
          // nicht erreichbar.
          //
          // Fallback: existiert (noch) keine video_mp4 (Altbestand, oder der
          // Worker hat sie früher bei kompakten Quellen übersprungen), spielt
          // das Studio direkt das Original. Das Studio ist authentifiziert,
          // also unbedenklich — nur eben evtl. größer / je nach Browser-Codec.
          const mp4 =
            f.kind === "video"
              ? f.renditions.find((r) => r.kind === "video_mp4")
              : undefined;
          const videoUrl = mp4
            ? await presignGet({ key: mp4.storageKey })
            : f.kind === "video"
            ? await presignGet({ key: f.storageKey })
            : null;

          // Sprite-Sheet zum Scrubbing — gleiche Form wie im Customer-View.
          const spriteRend =
            f.kind === "video"
              ? f.renditions.find((r) => r.kind === "sprite")
              : undefined;
          const sprite =
            spriteRend && spriteRend.metadata
              ? {
                  url: await presignGet({ key: spriteRend.storageKey }),
                  ...(spriteRend.metadata as {
                    interval: number;
                    cols: number;
                    rows: number;
                    tileWidth: number;
                    tileHeight: number;
                    frames: number;
                  }),
                }
              : null;

          const pages =
            f.pageCount && f.pageCount > 1
              ? await Promise.all(
                  Array.from({ length: f.pageCount }, async (_, p) => {
                    const pt = f.renditions.find(
                      (r) => r.kind === "thumb" && r.page === p
                    );
                    const pw =
                      f.renditions.find(
                        (r) => r.kind === "web" && r.page === p
                      ) ??
                      f.renditions.find(
                        (r) => r.kind === "preview" && r.page === p
                      );
                    return {
                      page: p,
                      thumbUrl: pt
                        ? await presignGet({ key: pt.storageKey })
                        : null,
                      webUrl: pw
                        ? await presignGet({ key: pw.storageKey })
                        : null,
                    };
                  })
                )
              : undefined;
          return {
            id: f.id,
            originalFilename: f.originalFilename,
            mimeType: f.mimeType,
            sizeBytes: Number(f.sizeBytes),
            kind: f.kind,
            status: f.status,
            errorMessage: f.errorMessage,
            width: f.width,
            height: f.height,
            sortIndex: f.sortIndex,
            sectionId: f.sectionId,
            createdAt: f.createdAt,
            thumbUrl,
            webUrl,
            videoUrl,
            sprite,
            pageCount: f.pageCount,
            pages,
            tags: f.tags.map((ft) => ft.tag),
            uploadedVia: f.uploadedVia,
            uploadLinkId: f.uploadLinkId,
            publicVisibility: f.publicVisibility,
            rejectedAt: f.rejectedAt,
            rejectedReason: f.rejectedReason,
            photo: photoMetaFromExif(f.exif),
            // #104: Quelle einer verknüpften Datei bzw. Zahl der
            // Sammelgalerien, in denen eine eigene Datei steckt.
            sourceGallery:
              f.gallery.id !== gallery.id ? { id: f.gallery.id, title: f.gallery.title } : null,
            collectionCount: isCollection(gallery) ? 0 : f._count.collectionLinks,
          };
        })
      );

      // #104: Sammelgalerien, die auf Dateien dieser Galerie verweisen –
      // für den Hinweis im Studio und die Warnung vor dem Löschen.
      const usedIn = isCollection(gallery)
        ? []
        : await prisma.gallery.findMany({
            where: {
              tenantId: req.tenantId,
              fileLinks: { some: { file: { galleryId: gallery.id } } },
            },
            select: {
              id: true,
              title: true,
              ownerId: true,
              collaborators: { where: { userId: s.user.id }, select: { userId: true } },
            },
            orderBy: { title: "asc" },
          });
      // Titles only of collections the user may open; the rest as a number,
      // so the hint and the delete warning stay complete.
      const usedInVisible = usedIn.filter((c) => canAccessGallery(s, c));

      return {
        gallery: {
          ...gallery,
          files,
          usedInCollections: usedInVisible.map((c) => ({ id: c.id, title: c.title })),
          usedInCollectionsHidden: usedIn.length - usedInVisible.length,
          fileCount: isCollection(gallery) ? files.length : gallery._count.files,
          tags: gallery.tags.map((gt) => gt.tag),
          hasPassword: !!gallery.passwordHash,
          passwordHash: undefined,
          _count: undefined,
        },
      };
    }
  );

  // -------------------------------------------------------------------------
  // PATCH /galleries/:id
  // -------------------------------------------------------------------------
  app.patch<{ Params: { id: string } }>(
    "/galleries/:id",
    async (req, reply) => {
      const s = req.requireAuth();
      const body = updateGallerySchema.parse(req.body);

      const existing = await prisma.gallery.findFirst({
        where: {
          id: req.params.id,
          tenantId: req.tenantId,
          ...galleryAccessWhere(s),
        },
        select: {
          id: true,
          tenantId: true,
          slug: true,
          watermarkEnabled: true,
          status: true,
          downloadEnabled: true,
          downloadOriginalsEnabled: true,
          downloadWebEnabled: true,
          heroUrl: true,
          eventLogoUrl: true,
          slideshowAudioUrl: true,
        },
      });
      if (!existing) return reply.status(404).send({ error: "not_found" });
      // Header assets only from this gallery's own upload prefix: the public
      // asset route presigns whatever key is stored here.
      for (const key of [body.heroUrl, body.eventLogoUrl, body.slideshowAudioUrl]) {
        if (key && !isGalleryAssetRef(existing.tenantId, existing.id, key)) {
          return reply.status(400).send({ error: "invalid_asset_key" });
        }
      }
      const assetProblem = await checkHeaderAssets([
        { kind: "hero", key: body.heroUrl, current: existing.heroUrl },
        { kind: "logo", key: body.eventLogoUrl, current: existing.eventLogoUrl },
        { kind: "audio", key: body.slideshowAudioUrl, current: existing.slideshowAudioUrl },
      ]);
      if (assetProblem) return reply.status(400).send(assetProblem);
      if (!resolveDownloadFlags(existing, body).ok) {
        return reply.status(400).send({ error: "download_variant_required" });
      }

      // Custom slug: owner or admin, not member. Changing it breaks any
      // link already shared with clients (same tradeoff as the tenant
      // subdomain change in routes/settings.ts), but the REACH is already
      // limited by galleryAccessWhere() above — an admin only ever gets
      // here for a gallery they own or collaborate on, an owner for any
      // gallery in the studio. Same "not a member" rule as canDeleteGallery.
      let newGallerySlug: string | undefined;
      if (body.slug !== undefined) {
        if (s.user.role !== "owner" && s.user.role !== "admin") {
          return reply.status(403).send({
            error: "gallery_slug_forbidden",
            message: "Nur Owner oder Admin können die Galerie-URL ändern.",
          });
        }
        const candidate = body.slug.trim().toLowerCase();
        const fmt = validateGallerySlugFormat(candidate);
        if (!fmt.ok) {
          return reply.status(400).send({
            error: "invalid_gallery_slug",
            message: fmt.message ?? "Ungültige Galerie-URL.",
          });
        }
        if (candidate !== existing.slug) {
          // Tenant-scoped uniqueness (@@unique([tenantId, slug])), same as
          // the create-flow retry loop above — two studios can share a
          // slug, so the check must not leak across tenants.
          //
          // Exception: single mode. There resolveGalleryBySlug() always
          // takes the slug-only path and returns null as soon as two
          // tenants share a slug — so a second tenant picking a slug that
          // the first already uses would silently 404 the first tenant's
          // shared links. Custom slugs are chosen by humans and collide far
          // more often than random ones, so check instance-wide there.
          const taken = await prisma.gallery.findFirst({
            where: {
              ...(config.DEPLOYMENT_MODE === "single"
                ? {}
                : { tenantId: req.tenantId }),
              slug: candidate,
              NOT: { id: existing.id },
            },
            select: { id: true },
          });
          if (taken) {
            return reply.status(409).send({
              error: "gallery_slug_taken",
              message: "Diese Galerie-URL ist bereits vergeben.",
            });
          }
        }
        newGallerySlug = candidate;
      }

      if (body.folderId) {
        const folder = await prisma.galleryFolder.findFirst({
          where: { id: body.folderId, tenantId: req.tenantId },
          select: { id: true },
        });
        if (!folder) {
          return reply
            .status(404)
            .send({ error: "folder_not_found", message: "Folder not found." });
        }
      }

      if (!(await isTenantBranding(req.tenantId, body.brandingId))) {
        return reply.status(400).send({ error: "bad_branding" });
      }

      const turningOnWatermark =
        body.watermarkEnabled === true && !existing.watermarkEnabled;
      const goingLive = body.status === "live" && existing.status !== "live";

      // Passwort-Hash vorbereiten (async → außerhalb des data-Spreads).
      let passwordHashUpdate: { passwordHash: string | null } | undefined;
      if (body.password !== undefined) {
        passwordHashUpdate = {
          passwordHash: body.password
            ? await hashPassword(body.password)
            : null,
        };
      }

      const updateGallery = (db: Prisma.TransactionClient) =>
        db.gallery.update({
          where: { id: existing.id },
          data: {
            ...(passwordHashUpdate ?? {}),
            ...(newGallerySlug !== undefined ? { slug: newGallerySlug } : {}),
            ...(body.title !== undefined ? { title: body.title } : {}),
            ...(body.folderId !== undefined ? { folderId: body.folderId } : {}),
            ...(body.description !== undefined
              ? { description: body.description }
              : {}),
            ...(body.mode !== undefined ? { mode: body.mode } : {}),
            // From now on it is the studio's own choice, not billing's.
            ...(body.status !== undefined
              ? { status: body.status, billingArchivedAt: null }
              : {}),
            ...(body.brandingId !== undefined
              ? { brandingId: body.brandingId }
              : {}),
            ...(body.downloadEnabled !== undefined
              ? { downloadEnabled: body.downloadEnabled }
              : {}),
            ...(body.downloadOriginalsEnabled !== undefined
              ? { downloadOriginalsEnabled: body.downloadOriginalsEnabled }
              : {}),
            ...(body.downloadWebEnabled !== undefined
              ? { downloadWebEnabled: body.downloadWebEnabled }
              : {}),
            ...(body.watermarkEnabled !== undefined
              ? { watermarkEnabled: body.watermarkEnabled }
              : {}),
            ...(body.commentsEnabled !== undefined
              ? { commentsEnabled: body.commentsEnabled }
              : {}),
            ...(body.ratingsEnabled !== undefined
              ? { ratingsEnabled: body.ratingsEnabled }
              : {}),
            ...(body.customerTagFilterEnabled !== undefined
              ? { customerTagFilterEnabled: body.customerTagFilterEnabled }
              : {}),
            ...(body.customerLabelMode !== undefined
              ? { customerLabelMode: body.customerLabelMode }
              : {}),
            ...(body.customerLabelToggleEnabled !== undefined
              ? { customerLabelToggleEnabled: body.customerLabelToggleEnabled }
              : {}),
            ...(body.publicAccess !== undefined
              ? { publicAccess: body.publicAccess }
              : {}),
            ...(body.selectionLimit !== undefined
              ? { selectionLimit: body.selectionLimit }
              : {}),
            ...(body.selectionReopenAllowed !== undefined
              ? { selectionReopenAllowed: body.selectionReopenAllowed }
              : {}),
            ...(body.expiresAt !== undefined
              ? {
                  expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
                }
              : {}),
            // Header-Customization — durchreichen wenn explizit gesetzt
            // (auch null → Feld leeren ist erlaubt).
            ...(body.heroFileId !== undefined ? { heroFileId: body.heroFileId } : {}),
            ...(body.heroUrl !== undefined ? { heroUrl: body.heroUrl } : {}),
            ...(body.heroOverlayColor !== undefined
              ? { heroOverlayColor: body.heroOverlayColor }
              : {}),
            ...(body.heroOverlayBlur !== undefined
              ? { heroOverlayBlur: body.heroOverlayBlur }
              : {}),
            ...(body.heroBackgroundColor !== undefined
              ? { heroBackgroundColor: body.heroBackgroundColor }
              : {}),
            ...(body.eventLogoUrl !== undefined
              ? { eventLogoUrl: body.eventLogoUrl }
              : {}),
            ...(body.eventLogoSize !== undefined
              ? { eventLogoSize: body.eventLogoSize }
              : {}),
            ...(body.welcomeMarkdown !== undefined
              ? { welcomeMarkdown: body.welcomeMarkdown }
              : {}),
            ...(body.heroLayout !== undefined
              ? { heroLayout: body.heroLayout }
              : {}),
            ...(body.fontHeading !== undefined
              ? { fontHeading: body.fontHeading }
              : {}),
            ...(body.fontBody !== undefined
              ? { fontBody: body.fontBody }
              : {}),
            ...(body.gridLayout !== undefined
              ? { gridLayout: body.gridLayout }
              : {}),
            ...(body.slideshowTransition !== undefined
              ? { slideshowTransition: body.slideshowTransition }
              : {}),
            ...(body.slideshowAudioUrl !== undefined
              ? { slideshowAudioUrl: body.slideshowAudioUrl }
              : {}),
            ...(body.footerMarkdown !== undefined
              ? { footerMarkdown: body.footerMarkdown }
              : {}),
            ...(body.colorBackground !== undefined
              ? { colorBackground: body.colorBackground }
              : {}),
            ...(body.colorAccent !== undefined
              ? { colorAccent: body.colorAccent }
              : {}),
            ...(body.printShopEnabled !== undefined
              ? { printShopEnabled: body.printShopEnabled }
              : {}),
          },
        });

      const activating = body.status !== undefined && body.status !== "archived";
      // findFirst above and this update aren't atomic — two concurrent
      // PATCHes claiming the same slug can both pass the availability
      // check and race to the DB unique index. Catch that as P2002 and
      // report it the same way as the pre-check above, instead of a 500.
      let updated;
      try {
        updated = await withPlanLimit(
          req.tenantId,
          turningOnWatermark || activating
            ? async (db) => {
                if (turningOnWatermark) {
                  const check = await checkFeatureAvailable(req.tenantId, "watermark", db);
                  if (!check.ok) return check;
                }
                return activating
                  ? checkGalleryReactivation(req.tenantId, existing.id, db)
                  : { ok: true };
              }
            : null,
          updateGallery
        );
      } catch (err) {
        if (
          newGallerySlug !== undefined &&
          err &&
          typeof err === "object" &&
          "code" in err &&
          err.code === "P2002"
        ) {
          return reply.status(409).send({
            error: "gallery_slug_taken",
            message: "Diese Galerie-URL ist bereits vergeben.",
          });
        }
        throw err;
      }
      if (!updated.ok) return reply.status(402).send(updated);
      const gallery = updated.value;

      // Watermark gerade eingeschaltet → für alle Files Watermark-Rendition
      // generieren (fire-and-forget — der Worker macht den Rest)
      if (turningOnWatermark) {
        // Auch verknüpfte Dateien einer Sammelgalerie (#104). Die Rendition
        // gehört zur Datei, also zur Quellgalerie – deshalb deren ID.
        // Hidden files too: they can be shown again at any time.
        const files = await prisma.file.findMany({
          where: {
            ...galleryFilesWhere(gallery.id),
            status: { in: ["ready", "hidden"] },
          },
          select: { id: true, galleryId: true },
        });
        for (const f of files) {
          await enqueue(Queues.FILE_PROCESSING, {
            type: "process_watermark",
            fileId: f.id,
            tenantId: req.tenantId,
            galleryId: f.galleryId,
          }).catch(() => {});
        }
        app.log.info(
          { galleryId: gallery.id, count: files.length },
          "watermark jobs enqueued"
        );
      }

      // Welche Felder wurden eigentlich geändert? Nicht alles ist
      // Audit-würdig, aber das Set ist klein genug, dass wir's einfach
      // mitschreiben. Vermeidet späteres Raten "was hat sich geändert".
      const changedFields = Object.entries(body)
        .filter(([, v]) => v !== undefined)
        .map(([k]) => k);
      await logEvent({
        tenantId: req.tenantId,
        actorType: "user",
        actorId: s.user.id,
        action: "gallery.update",
        targetType: "gallery",
        targetId: gallery.id,
        payload: { fields: changedFields },
        ipAddress: req.ip,
      });

      if (goingLive) {
        await publishEvent({
          tenantId: req.tenantId,
          eventType: "gallery.live",
          payload: {
            galleryId: gallery.id,
            // gallery.slug, not existing.slug: a single PATCH can change
            // the slug and flip status to live at the same time, and the
            // webhook should report the slug the gallery now actually has.
            slug: gallery.slug,
            title: gallery.title,
          },
        });
      }

      return { gallery: withoutPasswordHash(gallery) };
    }
  );

  // -------------------------------------------------------------------------
  // DELETE /galleries/:id
  // -------------------------------------------------------------------------
  // Hard delete. The S3 cleanup runs as a worker job. Three guards apply
  // before the actual delete, in this order:
  //   1. Role permission (canDeleteGallery) — stricter than normal
  //      access, see gallery-access.ts.
  //   2. The gallery must be archived — prevents deleting a live gallery
  //      a client might be looking at. Enforced server-side, not only in
  //      the UI, because the Lightroom plugin and scripts call the route
  //      directly.
  //   3. No print orders — PrintOrderItem.fileId is onDelete: Restrict,
  //      so a hard delete would otherwise take order/payment data with it
  //      or fail on the DB constraint. Checked both for orders placed in this gallery and
  //      for order items that print one of its files through a
  //      collection gallery (the order's galleryId is then another one).
  app.delete<{ Params: { id: string } }>(
    "/galleries/:id",
    async (req, reply) => {
      const s = req.requireAuth();
      const existing = await prisma.gallery.findFirst({
        where: {
          id: req.params.id,
          tenantId: req.tenantId,
          ...galleryAccessWhere(s),
        },
        select: { id: true, slug: true, status: true, ownerId: true },
      });
      if (!existing) return reply.status(404).send({ error: "not_found" });

      if (!canDeleteGallery(s)) {
        return reply.status(403).send({ error: "delete_not_allowed" });
      }
      if (existing.status !== "archived") {
        return reply.status(409).send({ error: "gallery_not_archived" });
      }
      const printOrderCount = await prisma.printOrder.count({
        where: { galleryId: existing.id },
      });
      const printItemCount =
        printOrderCount > 0
          ? 0
          : await prisma.printOrderItem.count({
              where: { file: { galleryId: existing.id } },
            });
      if (printOrderCount > 0 || printItemCount > 0) {
        return reply.status(409).send({ error: "gallery_has_print_orders" });
      }

      const tenantId = req.tenantId;

      // Storage first: originals, renditions (incl. HLS segments), ZIP
      // cache and gallery assets are removed by the worker
      // (cleanup_gallery). The job needs only the ids, so it does not
      // depend on rows the cascade removes, and it still runs if this
      // process dies right after the delete. The worker deletes nothing
      // while the gallery row exists: if the delete below fails, the
      // files stay. If the job cannot be queued the gallery stays and the
      // request fails — never answer 204 while the files would stay in
      // the bucket.
      try {
        await enqueueGalleryStorageCleanup(tenantId, existing.id);
      } catch (err) {
        req.log.error({ err, galleryId: existing.id },
                      "cleanup_gallery enqueue failed, gallery not deleted");
        return reply.status(503).send({
          error: "storage_cleanup_unavailable",
          message:
            "Storage cleanup could not be scheduled. Nothing was deleted; please try again.",
        });
      }

      // Collections showing files of this gallery keep their own ZIPs; the
      // links to its files disappear with the delete.
      const zipGalleries = await galleriesShowingFiles(existing.id);
      await prisma.gallery.delete({ where: { id: existing.id } });
      await invalidateZipCacheForGallery(zipGalleries, {
        log: app.log,
        reason: "gallery_deleted",
      });

      await logEvent({
        tenantId,
        actorType: "user",
        actorId: s.user.id,
        action: "gallery.delete",
        targetType: "gallery",
        targetId: existing.id,
        payload: { slug: existing.slug },
        ipAddress: req.ip,
      });

      await publishEvent({
        tenantId,
        eventType: "gallery.deleted",
        payload: { galleryId: existing.id, slug: existing.slug },
      });

      // Once more after the DB delete (best effort) for objects that
      // in-flight jobs (renditions, ZIP builds) wrote after the first
      // cleanup ran. cleanup_gallery is idempotent.
      await enqueueGalleryStorageCleanup(tenantId, existing.id).catch((err) => {
        app.log.warn({ err, galleryId: existing.id },
                     "post-delete cleanup_gallery enqueue failed");
      });

      return reply.status(204).send();
    }
  );

  // -------------------------------------------------------------------------
  // Section-CRUD (Kapitel-Verwaltung pro Galerie)
  // -------------------------------------------------------------------------
  // Sections sind optionale Kapitel innerhalb einer Galerie. Eine
  // Section gehört genau einer Galerie; Files gehören optional einer
  // Section (sectionId null = im Default-Bucket der Galerie). Sortier-
  // Reihenfolge über sortIndex (kleinster oben).
  //
  // Routes:
  //   GET    /galleries/:id/sections                — alle Sections + File-Counts
  //   POST   /galleries/:id/sections                — neue Section anlegen
  //   PATCH  /galleries/:id/sections/:sectionId     — Section bearbeiten
  //   DELETE /galleries/:id/sections/:sectionId     — Section löschen
  //                                                   (Files fallen zurück in Default)
  //   POST   /galleries/:id/sections/reorder        — sortIndex-Bulk-Update
  //   POST   /galleries/:id/sections/:sectionId/files — Files zuweisen (bulk)
  //   DELETE /galleries/:id/sections/files          — sectionId von Files entfernen

  const sectionCreateSchema = z.object({
    title: z.string().min(1).max(120),
    description: z.string().max(400).nullable().optional(),
    coverFileId: z.string().uuid().nullable().optional(),
    // Smart-Section: wenn gesetzt wird die Section bei Erstellung
    // initial mit den Files mit diesem Tag befuellt.
    autoTagId: z.string().uuid().nullable().optional(),
  });

  const sectionUpdateSchema = z.object({
    title: z.string().min(1).max(120).optional(),
    description: z.string().max(400).nullable().optional(),
    coverFileId: z.string().uuid().nullable().optional(),
    sortIndex: z.number().int().min(0).max(10_000).optional(),
    // Tag-Verknuepfung aendern. null = aus Smart wird manuell. Setzen
    // triggert NICHT automatisch einen Sync — der Aufrufer muss
    // /sync explizit aufrufen. Begruendung: User soll bewusst entscheiden
    // wann der erste Sync laeuft (verschiebt potenziell viele Files).
    autoTagId: z.string().uuid().nullable().optional(),
  });

  const sectionReorderSchema = z.object({
    // Liste von Section-IDs in gewünschter Reihenfolge. Wir setzen
    // sortIndex = position * 10 (Lücken für künftige Insert-Operationen
    // ohne Full-Reorder).
    order: z.array(z.string().uuid()).min(1).max(100),
  });

  const sectionAssignSchema = z.object({
    fileIds: z.array(z.string().uuid()).min(1).max(500),
  });

  /** Helfer: prüft Ownership der Galerie und gibt die Galerie-ID
   *  zurück. Wenn der User nicht der Owner ist oder die Galerie nicht
   *  im aktuellen Tenant liegt, returnt null (Caller schickt 404). */
  async function findAccessibleGallery(req: FastifyRequest, galleryId: string) {
    const s = req.requireAuth();
    return prisma.gallery.findFirst({
      where: { id: galleryId, tenantId: req.tenantId, ...galleryAccessWhere(s) },
      select: { id: true, kind: true },
    });
  }

  // GET /galleries/:id/sections
  app.get<{ Params: { id: string } }>(
    "/galleries/:id/sections",
    async (req, reply) => {
      const gallery = await findAccessibleGallery(req, req.params.id);
      if (!gallery) return reply.status(404).send({ error: "not_found" });

      const sections = await prisma.gallerySection.findMany({
        where: { galleryId: gallery.id },
        orderBy: { sortIndex: "asc" },
        select: {
          id: true,
          title: true,
          description: true,
          coverFileId: true,
          sortIndex: true,
          autoTagId: true,
          autoTag: {
            select: { id: true, name: true, color: true },
          },
          _count: { select: { files: true } },
        },
      });
      return {
        sections: sections.map((s) => ({
          id: s.id,
          title: s.title,
          description: s.description,
          coverFileId: s.coverFileId,
          sortIndex: s.sortIndex,
          fileCount: s._count.files,
          autoTagId: s.autoTagId,
          autoTag: s.autoTag,
        })),
      };
    }
  );

  // POST /galleries/:id/sections
  app.post<{ Params: { id: string } }>(
    "/galleries/:id/sections",
    async (req, reply) => {
      const gallery = await findAccessibleGallery(req, req.params.id);
      if (!gallery) return reply.status(404).send({ error: "not_found" });
      // Abschnitte gibt es in Sammelgalerien (#104) vorerst nicht.
      if (gallery.kind === "collection") {
        return reply.status(409).send({ error: "collection_gallery" });
      }
      const body = sectionCreateSchema.parse(req.body);

      // coverFileId muss zur selben Galerie gehören (anwendungsseitiger
      // Check, weil das Schema keinen Composite-Constraint hat).
      if (body.coverFileId) {
        const f = await prisma.file.findFirst({
          where: { id: body.coverFileId, galleryId: gallery.id },
          select: { id: true },
        });
        if (!f) return reply.status(400).send({ error: "invalid_cover_file" });
      }

      // autoTagId muss zum gleichen Tenant gehoeren — sonst koennte
      // ein User Sections auf fremde Tags binden.
      if (body.autoTagId) {
        const t = await prisma.tag.findFirst({
          where: { id: body.autoTagId, tenantId: req.tenantId },
          select: { id: true },
        });
        if (!t) return reply.status(400).send({ error: "invalid_auto_tag" });
      }

      // sortIndex auf max+10 setzen, damit neue Section ans Ende kommt
      const last = await prisma.gallerySection.findFirst({
        where: { galleryId: gallery.id },
        orderBy: { sortIndex: "desc" },
        select: { sortIndex: true },
      });
      const sortIndex = (last?.sortIndex ?? -10) + 10;

      const section = await prisma.gallerySection.create({
        data: {
          galleryId: gallery.id,
          title: body.title,
          description: body.description ?? null,
          coverFileId: body.coverFileId ?? null,
          autoTagId: body.autoTagId ?? null,
          sortIndex,
        },
      });
      return { section };
    }
  );

  // PATCH /galleries/:id/sections/:sectionId
  app.patch<{ Params: { id: string; sectionId: string } }>(
    "/galleries/:id/sections/:sectionId",
    async (req, reply) => {
      const gallery = await findAccessibleGallery(req, req.params.id);
      if (!gallery) return reply.status(404).send({ error: "not_found" });
      const body = sectionUpdateSchema.parse(req.body);

      const section = await prisma.gallerySection.findFirst({
        where: { id: req.params.sectionId, galleryId: gallery.id },
        select: { id: true },
      });
      if (!section) return reply.status(404).send({ error: "not_found" });

      if (body.coverFileId) {
        const f = await prisma.file.findFirst({
          where: { id: body.coverFileId, galleryId: gallery.id },
          select: { id: true },
        });
        if (!f) return reply.status(400).send({ error: "invalid_cover_file" });
      }

      if (body.autoTagId) {
        const t = await prisma.tag.findFirst({
          where: { id: body.autoTagId, tenantId: req.tenantId },
          select: { id: true },
        });
        if (!t) return reply.status(400).send({ error: "invalid_auto_tag" });
      }

      const updated = await prisma.gallerySection.update({
        where: { id: section.id },
        data: {
          ...(body.title !== undefined ? { title: body.title } : {}),
          ...(body.description !== undefined
            ? { description: body.description }
            : {}),
          ...(body.coverFileId !== undefined
            ? { coverFileId: body.coverFileId }
            : {}),
          ...(body.sortIndex !== undefined ? { sortIndex: body.sortIndex } : {}),
          ...(body.autoTagId !== undefined
            ? { autoTagId: body.autoTagId }
            : {}),
        },
      });
      return { section: updated };
    }
  );

  // POST /galleries/:id/sections/:sectionId/sync
  // -------------------------------------------------------------------------
  // Smart-Section synchronisieren: alle Files mit dem auto-Tag bekommen
  // sectionId = section.id, alle Files die aktuell in der Section sind
  // aber den Tag NICHT haben werden auf sectionId = null zurueckgesetzt.
  //
  // Wirft 400 wenn die Section keinen autoTagId hat — Sync ist nur fuer
  // Smart-Sections sinnvoll.
  app.post<{ Params: { id: string; sectionId: string } }>(
    "/galleries/:id/sections/:sectionId/sync",
    async (req, reply) => {
      const gallery = await findAccessibleGallery(req, req.params.id);
      if (!gallery) return reply.status(404).send({ error: "not_found" });

      const section = await prisma.gallerySection.findFirst({
        where: { id: req.params.sectionId, galleryId: gallery.id },
        select: { id: true, autoTagId: true },
      });
      if (!section) return reply.status(404).send({ error: "not_found" });
      if (!section.autoTagId) {
        return reply.status(400).send({
          error: "not_a_smart_section",
          message: "Section hat keinen auto-Tag — Sync nur fuer Smart-Sections.",
        });
      }

      // Files mit dem Tag finden
      const matchingFiles = await prisma.file.findMany({
        where: {
          galleryId: gallery.id,
          tags: { some: { tagId: section.autoTagId } },
        },
        select: { id: true },
      });
      const matchingIds = matchingFiles.map((f) => f.id);

      // Atomisches Update via Transaction: erst alle aktuellen
      // Section-Files raus die NICHT mehr passen, dann die passenden
      // rein. Beide updateMany sind idempotent, aber wir vermeiden
      // einen Zwischenzustand 'leere Section'.
      const [removed, added] = await prisma.$transaction([
        prisma.file.updateMany({
          where: {
            galleryId: gallery.id,
            sectionId: section.id,
            id: matchingIds.length > 0 ? { notIn: matchingIds } : undefined,
          },
          data: { sectionId: null },
        }),
        prisma.file.updateMany({
          where: {
            galleryId: gallery.id,
            id: { in: matchingIds },
            // Nur Files updaten die NICHT schon in der Section sind —
            // sonst no-op aber irrelevant, updateMany ist trotzdem
            // O(matched) in der DB. Lassen wir's einfach laufen.
          },
          data: { sectionId: section.id },
        }),
      ]);

      return {
        ok: true,
        sectionId: section.id,
        added: added.count,
        removed: removed.count,
        totalNow: matchingIds.length,
      };
    }
  );

  // DELETE /galleries/:id/sections/:sectionId
  app.delete<{ Params: { id: string; sectionId: string } }>(
    "/galleries/:id/sections/:sectionId",
    async (req, reply) => {
      const gallery = await findAccessibleGallery(req, req.params.id);
      if (!gallery) return reply.status(404).send({ error: "not_found" });

      const section = await prisma.gallerySection.findFirst({
        where: { id: req.params.sectionId, galleryId: gallery.id },
        select: { id: true },
      });
      if (!section) return reply.status(404).send({ error: "not_found" });

      // ON DELETE SET NULL auf files.sectionId — Files fallen
      // automatisch in den Default-Bucket zurück.
      await prisma.gallerySection.delete({ where: { id: section.id } });
      return { ok: true };
    }
  );

  // POST /galleries/:id/sections/reorder
  app.post<{ Params: { id: string } }>(
    "/galleries/:id/sections/reorder",
    async (req, reply) => {
      const gallery = await findAccessibleGallery(req, req.params.id);
      if (!gallery) return reply.status(404).send({ error: "not_found" });
      const body = sectionReorderSchema.parse(req.body);

      // Alle Sections der Galerie holen und gegen die übergebene Liste
      // matchen. Sections die nicht in der Reorder-Liste stehen, werden
      // ignoriert (kann passieren wenn der Studio-Client veraltete
      // Daten hat).
      const existing = await prisma.gallerySection.findMany({
        where: { galleryId: gallery.id },
        select: { id: true },
      });
      const known = new Set(existing.map((s) => s.id));

      // sortIndex = position * 10 — gibt Lücken für künftige Insertions
      // ohne dass wir alles neu nummerieren müssen.
      const updates = body.order
        .filter((id) => known.has(id))
        .map((id, idx) =>
          prisma.gallerySection.update({
            where: { id },
            data: { sortIndex: idx * 10 },
          })
        );
      await prisma.$transaction(updates);
      return { ok: true };
    }
  );

  // POST /galleries/:id/sections/:sectionId/files — Files in Section assignen
  app.post<{ Params: { id: string; sectionId: string } }>(
    "/galleries/:id/sections/:sectionId/files",
    async (req, reply) => {
      const gallery = await findAccessibleGallery(req, req.params.id);
      if (!gallery) return reply.status(404).send({ error: "not_found" });
      const body = sectionAssignSchema.parse(req.body);

      const section = await prisma.gallerySection.findFirst({
        where: { id: req.params.sectionId, galleryId: gallery.id },
        select: { id: true },
      });
      if (!section) return reply.status(404).send({ error: "not_found" });

      // updateMany mit Filter auf galleryId — verhindert dass Files
      // anderer Galerien per ID-Manipulation eingehängt werden.
      const res = await prisma.file.updateMany({
        where: {
          id: { in: body.fileIds },
          galleryId: gallery.id,
        },
        data: { sectionId: section.id },
      });
      return { assigned: res.count };
    }
  );

  // DELETE /galleries/:id/sections/files — sectionId der gegebenen Files entfernen
  app.delete<{ Params: { id: string } }>(
    "/galleries/:id/sections/files",
    async (req, reply) => {
      const gallery = await findAccessibleGallery(req, req.params.id);
      if (!gallery) return reply.status(404).send({ error: "not_found" });
      const body = sectionAssignSchema.parse(req.body);

      const res = await prisma.file.updateMany({
        where: {
          id: { in: body.fileIds },
          galleryId: gallery.id,
        },
        data: { sectionId: null },
      });
      return { removed: res.count };
    }
  );

  // -------------------------------------------------------------------------
  // GET /galleries/:id/stats — Aggregierte Auswertungen für die Studio-UI
  // -------------------------------------------------------------------------
  // Liefert pro Galerie:
  //   - Visit-Counts pro Tag (letzte 30 Tage), basierend auf share.unlock-Events
  //   - Pro-Access-Aufschlüsselung (Visits, Likes, Kommentare)
  //   - Top-Files nach Like-Anzahl
  //   - Download-Aktivität (single + zip getrennt)
  //
  // Bewusst ALLES in eine Route — die UI zeigt die vier Sektionen
  // zusammen, ein Roundtrip statt vier ist freundlicher zum Backend
  // und vermeidet asynchrone UI-Glitches beim Re-Render. Die Queries
  // sind alle leicht (max ~30 Tage, max top-20 Files), insgesamt
  // sub-100ms.
  app.get<{ Params: { id: string } }>(
    "/galleries/:id/stats",
    async (req, reply) => {
      const s = req.requireAuth();
      const gallery = await prisma.gallery.findFirst({
        where: {
          id: req.params.id,
          tenantId: req.tenantId,
          ...galleryAccessWhere(s),
        },
        select: { id: true },
      });
      if (!gallery) return reply.status(404).send({ error: "not_found" });

      const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

      // 1) Visits pro Tag (letzte 30 Tage). share.unlock ist der einzige
      //    Event, der zuverlässig pro Visitor pro 8h-Cookie-Window
      //    geloggt wird — also keine künstliche Inflation durch Reloads.
      //
      //    DATE_TRUNC liefert uns Tages-Buckets in der DB-Zeitzone (UTC).
      //    Für die UI tut's das — Datumsanzeige passt der Client an.
      const dailyVisits = await prisma.$queryRaw<
        Array<{ day: Date; count: bigint }>
      >`
        SELECT DATE_TRUNC('day', "createdAt") AS day, COUNT(*)::bigint AS count
        FROM events
        WHERE "tenantId" = ${req.tenantId}::uuid
          AND action = 'share.unlock'
          AND "targetType" = 'gallery'
          AND "targetId" = ${gallery.id}
          AND "createdAt" >= ${since}
        GROUP BY day
        ORDER BY day ASC
      `;

      // 2) Pro-Access-Aufschlüsselung. Anonyme Visitors (actorId=null)
      //    summieren wir in einen einzigen "Anonym"-Bucket — sonst hätte
      //    die UI eine endlose Liste namenloser Zeilen.
      const accesses = await prisma.galleryAccess.findMany({
        where: { galleryId: gallery.id },
        select: {
          id: true,
          label: true,
          finalizedAt: true,
          _count: {
            select: {
              selections: { where: { liked: true } },
              comments: true,
            },
          },
        },
      });

      // Visits pro Access (nochmal über Events, mit actorId-Group)
      const visitsByActor = await prisma.event.groupBy({
        by: ["actorId"],
        where: {
          tenantId: req.tenantId,
          action: "share.unlock",
          targetType: "gallery",
          targetId: gallery.id,
        },
        _count: true,
      });
      const visitsByAccessId = new Map<string, number>();
      let anonymousVisits = 0;
      for (const v of visitsByActor) {
        if (v.actorId) {
          visitsByAccessId.set(v.actorId, v._count);
        } else {
          anonymousVisits += v._count;
        }
      }

      const accessStats = accesses.map((a) => ({
        accessId: a.id,
        label: a.label,
        visits: visitsByAccessId.get(a.id) ?? 0,
        likes: a._count.selections,
        comments: a._count.comments,
        finalized: !!a.finalizedAt,
      }));

      // 3) Top-Files nach Like-Anzahl. Limit 20 — mehr wäre
      //    Schroteffekt-Liste, wenn der Photograph 5000 Files
      //    hochgeladen hat. Die UI bietet ggf. später "alle anzeigen".
      const topFiles = await prisma.selection.groupBy({
        by: ["fileId"],
        where: {
          liked: true,
          // über die Freigabe-Links dieser Galerie (#104)
          access: { galleryId: gallery.id },
        },
        _count: true,
        orderBy: { _count: { fileId: "desc" } },
        take: 20,
      });

      // Filenames für die Top-Files in einer Query nachholen statt N+1
      const topFileIds = topFiles.map((f) => f.fileId);
      const topFileMeta =
        topFileIds.length > 0
          ? await prisma.file.findMany({
              where: { id: { in: topFileIds } },
              select: {
                id: true,
                originalFilename: true,
                kind: true,
              },
            })
          : [];
      const fileMetaById = new Map(topFileMeta.map((f) => [f.id, f]));

      const topLikedFiles = topFiles
        .map((f) => {
          const meta = fileMetaById.get(f.fileId);
          if (!meta) return null;
          return {
            fileId: f.fileId,
            filename: meta.originalFilename,
            kind: meta.kind,
            likes: f._count,
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);

      // 4) Downloads. Wir splitten in zip / single / rendition, weil
      //    das im Studio interessante Sub-Cuts sind (zip = "alle
      //    runtergeladen", single = "ein einzelnes Original",
      //    rendition = "Web-Variante" — letzteres wahrscheinlich
      //    geringer Erkenntnisgewinn, aber zur Vollständigkeit).
      const downloadsByKind = await prisma.downloadLog.groupBy({
        by: ["kind"],
        where: { galleryId: gallery.id },
        _count: true,
      });
      const downloadsTotal = downloadsByKind.reduce(
        (sum, d) => sum + d._count,
        0
      );

      const dailyDownloads = await prisma.$queryRaw<
        Array<{ day: Date; count: bigint }>
      >`
        SELECT DATE_TRUNC('day', "createdAt") AS day, COUNT(*)::bigint AS count
        FROM download_logs
        WHERE "galleryId" = ${gallery.id}::uuid
          AND "createdAt" >= ${since}
        GROUP BY day
        ORDER BY day ASC
      `;

      return {
        // Cast bigint → number; bei den Größenordnungen (max ein paar
        // 1000 visits/day) safe.
        dailyVisits: dailyVisits.map((r) => ({
          day: r.day.toISOString(),
          count: Number(r.count),
        })),
        anonymousVisits,
        accessStats,
        topLikedFiles,
        downloadsByKind: downloadsByKind.map((d) => ({
          kind: d.kind,
          count: d._count,
        })),
        downloadsTotal,
        dailyDownloads: dailyDownloads.map((r) => ({
          day: r.day.toISOString(),
          count: Number(r.count),
        })),
      };
    }
  );

  // -------------------------------------------------------------------------
  // GET /g/:slug — Kunden-Sicht, Meta + Gate-Info
  // -------------------------------------------------------------------------
  // Liefert nur das Minimum: Titel, Branding, ob Passwort/Token nötig.
  // While the gallery is locked, chapters, welcome text, slideshow music and
  // settings are left out. Title, description and header image stay: the unlock
  // screen and the link preview (g/[slug]/layout.tsx) use them.
  // Files kommen erst nach /unlock + gültigem Visitor-Cookie.
  app.get<{
    Params: { slug: string };
    Querystring: { t?: string };
  }>("/g/:slug", async (req, reply) => {
    const gallery = await resolveGalleryBySlug(req, req.params.slug, {
      select: {
        id: true,
        slug: true,
        title: true,
        description: true,
        mode: true,
        status: true,
        downloadEnabled: true,
        downloadOriginalsEnabled: true,
        downloadWebEnabled: true,
        watermarkEnabled: true,
        commentsEnabled: true,
        ratingsEnabled: true,
        customerTagFilterEnabled: true,
        customerLabelMode: true,
        customerLabelToggleEnabled: true,
        selectionLimit: true,
        selectionReopenAllowed: true,
        passwordHash: true,
        publicAccess: true,
        expiresAt: true,
        tenantId: true,
        brandingId: true,
        // Header-Customization
        heroFileId: true,
        heroUrl: true,
        heroOverlayColor: true,
        heroOverlayBlur: true,
        heroBackgroundColor: true,
        eventLogoUrl: true,
        eventLogoSize: true,
        welcomeMarkdown: true,
        heroLayout: true,
        footerMarkdown: true,
        colorBackground: true,
        colorAccent: true,
        fontHeading: true,
        fontBody: true,
        gridLayout: true,
        slideshowTransition: true,
        slideshowAudioUrl: true,
        tenant: { select: { status: true } },
      },
    });
    if (!gallery || gallery.status !== "live") {
      return reply.status(404).send({ error: "not_found" });
    }
    if (!isTenantPubliclyVisible(gallery.tenant.status)) {
      return reply
        .status(503)
        .send({ error: "tenant_unavailable" });
    }
    // Billing-Archiv: ein archiviertes Studio (Abo lange inaktiv) nimmt
    // seine Galerien offline, bis wieder ein Abo besteht.
    if (await isStudioArchived(gallery.tenantId)) {
      return reply.status(503).send({ error: "gallery_archived" });
    }
    if (gallery.expiresAt && gallery.expiresAt < new Date()) {
      return reply.status(410).send({ error: "expired" });
    }

    // Prüfen, ob das Visitor-Cookie schon einen gültigen Zugang gibt
    // (auto-unlock bei erneutem Aufruf). Konsistent zu loadVisitor:
    // Link-Ablauf und publicAccess werden berücksichtigt.
    const cookieName = visitorCookieName(gallery.id);
    const cookie = req.cookies?.[cookieName];
    let unlocked = false;
    // Did the cookie unlock through a share link (an access)? Then the
    // portal below leaves it alone: the visitor chose that link.
    let unlockedByLink = false;
    // Access of a still valid portal cookie: re-picked below, so a customer
    // who meanwhile got their own access moves over to it.
    let portalAccessId: string | null = null;
    if (cookie) {
      const claims = verifyVisitorToken(cookie);
      if (claims && claims.gid === gallery.id) {
        if (claims.aid && claims.cus) {
          // Opened through the portal earlier: valid while the customer
          // still has the access. Otherwise fall through to the portal
          // check below, which may find another access or none.
          const access = await prisma.galleryAccess.findUnique({
            where: { id: claims.aid },
            select: { passwordHash: true, galleryId: true, expiresAt: true },
          });
          unlocked =
            !!access &&
            access.galleryId === gallery.id &&
            (access.expiresAt === null || access.expiresAt >= new Date()) &&
            cookiePasswordOk(access.passwordHash, claims) &&
            (await customerStillHasAccess(req, claims.cus, claims.aid));
          if (unlocked) portalAccessId = claims.aid;
        } else if (claims.aid) {
          const access = await prisma.galleryAccess.findUnique({
            where: { id: claims.aid },
            select: {
              expiresAt: true,
              galleryId: true,
              passwordHash: true,
            },
          });
          const linkValid =
            access &&
            access.galleryId === gallery.id &&
            (access.expiresAt === null || access.expiresAt >= new Date());
          if (linkValid) {
            // Token-Inhaber: Galerie-Passwort gilt nicht, nur ein
            // eigenes Link-Passwort (falls gesetzt, gegen aktuellen Stand).
            unlocked = cookiePasswordOk(access?.passwordHash, claims);
            unlockedByLink = unlocked;
          } else {
            // Link ungültig → wie anonym behandeln.
            unlocked =
              gallery.publicAccess &&
              cookiePasswordOk(gallery.passwordHash, claims);
          }
        } else {
          // Anonymes Cookie: Galerie-Passwort + publicAccess gelten.
          unlocked =
            gallery.publicAccess &&
            cookiePasswordOk(gallery.passwordHash, claims);
        }
      }
    }

    // Customer portal (#100): a signed-in customer with an access to this
    // gallery gets in like with their personal link: no token in the URL,
    // no gallery password. Their account is the proof, so a link password
    // does not apply either. An anonymous cookie (gallery password only) is
    // upgraded, so the customer's picks land in their access.
    let viaCustomer = false;
    if (!unlockedByLink) {
      const ca = await customerGalleryAccess(req, gallery);
      if (ca && ca.accessId === portalAccessId) {
        // Same access as the cookie already carries: nothing to renew.
        viaCustomer = true;
      } else if (ca) {
        reply.setCookie(
          cookieName,
          createVisitorToken({
            gid: gallery.id,
            aid: ca.accessId,
            pw: true,
            pwfp: ca.passwordHash ? passwordFingerprint(ca.passwordHash) : null,
            cus: ca.customerId,
          }),
          {
            path: "/",
            httpOnly: true,
            sameSite: "lax",
            secure: req.protocol === "https",
            maxAge: 8 * 60 * 60,
          }
        );
        unlocked = true;
        viaCustomer = true;
        await prisma.galleryAccess
          .update({
            where: { id: ca.accessId },
            data: { lastAccessAt: new Date(), accessCount: { increment: 1 } },
          })
          .catch(() => {});
        await logEvent({
          tenantId: gallery.tenantId,
          actorType: "customer",
          actorId: ca.customerId,
          action: "share.unlock",
          targetType: "gallery",
          targetId: gallery.id,
          payload: { viaCustomer: true, accessId: ca.accessId },
          ipAddress: req.ip,
        });
      }
    }

    // The same rule as loadVisitor(): a public gallery without a password is
    // open without a cookie, although `unlocked` is still false then.
    const contentOpen = unlocked || (gallery.publicAccess && !gallery.passwordHash);

    const branding = await resolveGalleryBranding({
      galleryBrandingId: gallery.brandingId,
      tenantId: gallery.tenantId,
    });
    const faviconUrl = await resolvePageFaviconUrl(gallery.tenantId, branding);
    const tenantRow = await prisma.tenant.findUnique({
      where: { id: gallery.tenantId },
      select: { displayName: true, name: true },
    });
    const studioName = tenantRow?.displayName ?? tenantRow?.name ?? null;

    // Hero-File auflösen: wenn heroFileId gesetzt, geben wir einen
    // Presigned-URL zur Web-Rendition zurück. Bevorzugt web_jpeg
    // (kunden-freundliches Format), fallback web (webp).
    let heroFileUrl: string | null = null;
    if (gallery.heroFileId) {
      const heroFile = await prisma.file.findFirst({
        // A hero the studio has hidden since is not shown any more.
        where: visitorFileWhere(gallery.id, gallery.heroFileId),
        select: {
          id: true,
          renditions: {
            where: { kind: { in: ["web_jpeg", "web"] } },
            select: { kind: true, storageKey: true },
          },
        },
      });
      if (heroFile && heroFile.renditions.length > 0) {
        // web_jpeg zuerst, sonst web. Beide werden hier akzeptiert,
        // damit Galerien aus der Zeit vor web_jpeg auch funktionieren.
        const r =
          heroFile.renditions.find((x) => x.kind === "web_jpeg") ??
          heroFile.renditions[0];
        heroFileUrl = await presignGet({ key: r.storageKey });
      }
    }

    // Asset-URLs für Hero-Upload und Logo: voller API-Pfad inkl.
    // /api/v1/-Prefix, damit Frontend (das den Wert direkt in <img src>
    // setzt) ohne weitere URL-Manipulation lädt. Wir verwenden den
    // gleichen Same-Origin-Pfad wie Frontend-fetch — kein NEXT_PUBLIC-
    // Resolving nötig.
    //
    // Cache-Buster (?v=<hash>): die Asset-Route schickt
    // Cache-Control: max-age=300, weil mehrfaches Aufrufen des
    // gleichen Hero/Logo nicht jedes Mal eine neue Signatur braucht.
    // Aber: wenn das Studio einen NEUEN Hero hochlädt, ändert sich
    // der Storage-Key. Damit der Customer-Browser nicht 5 Minuten
    // das alte Bild aus seinem Cache zeigt, hängen wir einen kurzen
    // Hash des Storage-Keys an die URL — wechselt der Key, wechselt
    // der URL, und der Browser holt das neue Bild sofort.
    const cacheBust = (key: string) =>
      "?v=" + createHash("sha1").update(key).digest("hex").slice(0, 8);
    // A stored value outside the gallery's own asset prefix (foreign key,
    // external URL from before PATCH refused them) counts as no asset.
    const heroKey = servableGalleryAsset(gallery.tenantId, gallery.id, gallery.heroUrl);
    const eventLogoKey = servableGalleryAsset(
      gallery.tenantId,
      gallery.id,
      gallery.eventLogoUrl
    );
    const slideshowAudioKey = servableGalleryAsset(
      gallery.tenantId,
      gallery.id,
      gallery.slideshowAudioUrl
    );
    // The asset route serves the header image to unlocked visitors only. The
    // link preview is fetched without a cookie, so a locked gallery gets a
    // signed URL.
    const heroUploadUrl = heroKey
      ? `/api/v1/g/${gallery.slug}/assets/hero${cacheBust(heroKey)}${
          contentOpen ? "" : `&preview=${heroPreviewSignature(gallery.id, heroKey)}`
        }`
      : null;
    const eventLogoPublicUrl = eventLogoKey
      ? `/api/v1/g/${gallery.slug}/assets/logo${cacheBust(eventLogoKey)}`
      : null;
    const slideshowAudioPublicUrl = contentOpen && slideshowAudioKey
      ? `/api/v1/g/${gallery.slug}/assets/audio${cacheBust(slideshowAudioKey)}`
      : null;

    // Sections (Kapitel) der Galerie. Wenn keine Sections angelegt
    // sind, returnen wir ein leeres Array — das Frontend rendert
    // dann den klassischen Hauptraster-Modus. Cover-File-Thumb wird
    // mit signiertem URL durchgereicht, damit das Customer-View
    // Section-Header mit Bildern rendern kann.
    const sectionRows = contentOpen
      ? await prisma.gallerySection.findMany({
          where: { galleryId: gallery.id },
          orderBy: { sortIndex: "asc" },
          select: {
            id: true,
            title: true,
            description: true,
            coverFileId: true,
            sortIndex: true,
          },
        })
      : [];
    // Cover-Thumb-URLs für alle Cover-File-IDs vorab in einer
    // Query holen, dann pro Section zuordnen — vermeidet N+1.
    const coverFileIds = sectionRows
      .map((s) => s.coverFileId)
      .filter((id): id is string => !!id);
    let coverThumbByFileId = new Map<string, string>();
    if (coverFileIds.length > 0) {
      const covers = await prisma.file.findMany({
        where: { id: { in: coverFileIds }, ...visitorFilesWhere(gallery.id) },
        select: {
          id: true,
          renditions: {
            where: { kind: "thumb" },
            select: { storageKey: true },
            take: 1,
          },
        },
      });
      for (const c of covers) {
        const thumb = c.renditions[0];
        if (thumb) {
          coverThumbByFileId.set(
            c.id,
            await presignGet({ key: thumb.storageKey })
          );
        }
      }
    }
    const sections = sectionRows.map((s) => ({
      id: s.id,
      title: s.title,
      description: s.description,
      coverThumbUrl: s.coverFileId
        ? coverThumbByFileId.get(s.coverFileId) ?? null
        : null,
      sortIndex: s.sortIndex,
    }));

    return {
      gallery: {
        id: gallery.id,
        slug: gallery.slug,
        title: gallery.title,
        description: gallery.description,
        mode: gallery.mode,
        downloadEnabled: gallery.downloadEnabled,
        downloadOriginalsEnabled: gallery.downloadOriginalsEnabled,
        downloadWebEnabled: gallery.downloadWebEnabled,
        watermarkEnabled: gallery.watermarkEnabled,
        commentsEnabled: gallery.commentsEnabled,
        ratingsEnabled: gallery.ratingsEnabled,
        customerTagFilterEnabled: gallery.customerTagFilterEnabled,
        // Welche Bild-Bezeichnung der Kunde sieht und ob er sie selbst
        // ausblenden darf. Bei "hidden" liefert /files gar keinen
        // Dateinamen mit — das Frontend blendet dann auch die
        // "nach Name sortieren"-Option aus.
        customerLabelMode: gallery.customerLabelMode,
        customerLabelToggleEnabled: gallery.customerLabelToggleEnabled,
        selectionLimit: gallery.selectionLimit,
        // Nach der Abgabe: darf der Kunde selbst wieder öffnen?
        selectionReopenAllowed: gallery.selectionReopenAllowed,
        requiresPassword: !!gallery.passwordHash,
        publicAccess: gallery.publicAccess,
        unlocked,
        // Opened through the customer portal: the gallery offers a way
        // back to it (#100).
        viaCustomer,
        branding,
        // Favicon der Galerie, fertig aufgeloest: Branding-Profil ->
        // Studio -> null. Bewusst NEBEN branding und nicht darin, weil
        // branding null ist, wenn das Studio gar kein Profil angelegt
        // hat — ein Self-Hoster mit Studio-Favicon aber ohne Branding
        // bekaeme sonst nie sein eigenes Icon.
        faviconUrl,
        // Oeffentlicher Studio-Name fuer Titel und Share-Vorschau.
        // NICHT branding.name: das ist die interne Profilbezeichnung
        // ("Standard", "Hochzeit-Style") und hat im Browser-Tab nichts
        // zu suchen.
        studioName,
        // Header-Customization durchreichen
        header: {
          // Render-Variante: minimal | splash | side_by_side | centered
          layout: gallery.heroLayout,
          // heroImageUrl: relativer URL zum Bild (entweder File-Rendition
          // oder Upload-Asset) — Frontend baut mit api-base zusammen.
          heroImageUrl: heroFileUrl ?? heroUploadUrl,
          overlayColor: gallery.heroOverlayColor,
          overlayBlur: gallery.heroOverlayBlur,
          backgroundColor: gallery.heroBackgroundColor,
          eventLogoUrl: eventLogoPublicUrl,
          eventLogoSize: gallery.eventLogoSize,
          welcomeMarkdown: contentOpen ? gallery.welcomeMarkdown : null,
        },
        // Footer + Galerie-Farben überschreiben Branding-Werte nur
        // für diese Galerie. null bedeutet "kein Override → Branding
        // gewinnt".
        footerMarkdown: gallery.footerMarkdown,
        colors: {
          background: gallery.colorBackground,
          accent: gallery.colorAccent,
        },
        fonts: {
          heading: gallery.fontHeading,
          body: gallery.fontBody,
        },
        gridLayout: gallery.gridLayout,
        slideshowTransition: gallery.slideshowTransition,
        slideshowAudioUrl: slideshowAudioPublicUrl,
        sections,
        ...(contentOpen ? {} : LOCKED_GALLERY_SETTINGS),
      },
    };
  });

  // -------------------------------------------------------------------------
  // POST /g/:slug/unlock — Passwort/Token einlösen
  // -------------------------------------------------------------------------
  app.post<{
    Params: { slug: string };
    Body: { password?: string; token?: string };
  }>(
    "/g/:slug/unlock",
    {
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
    },
    async (req, reply) => {
      const body = unlockSchema.parse(req.body);
      const gallery = await resolveGalleryBySlug(req, req.params.slug, {
        select: {
          id: true,
          tenantId: true,
          status: true,
          expiresAt: true,
          passwordHash: true,
          publicAccess: true,
          tenant: { select: { status: true } },
        },
      });
      if (!gallery || gallery.status !== "live") {
        return reply.status(404).send({ error: "not_found" });
      }
      if (!isTenantPubliclyVisible(gallery.tenant.status)) {
        return reply.status(503).send({ error: "tenant_unavailable" });
      }
      if (await isStudioArchived(gallery.tenantId)) {
        return reply.status(503).send({ error: "gallery_archived" });
      }
      if (gallery.expiresAt && gallery.expiresAt < new Date()) {
        return reply.status(410).send({ error: "expired" });
      }

      // 1. Token zuerst auflösen — wir brauchen ggf. das Link-Passwort,
      //    bevor wir entscheiden, welches Passwort gilt.
      let accessId: string | null = null;
      let linkPasswordHash: string | null = null;
      if (body.token) {
        const access = await prisma.galleryAccess.findUnique({
          where: { token: body.token },
          select: {
            id: true,
            galleryId: true,
            expiresAt: true,
            passwordHash: true,
          },
        });
        if (access && access.galleryId === gallery.id) {
          // Token gehört zur Galerie. Abgelaufen → klare Meldung
          // (kein Enumeration-Risiko, der Token war ja gültig).
          if (access.expiresAt && access.expiresAt < new Date()) {
            return reply.status(410).send({ error: "link_expired" });
          }
          accessId = access.id;
          linkPasswordHash = access.passwordHash;
          // Audit-Count + last-access aktualisieren
          await prisma.galleryAccess
            .update({
              where: { id: access.id },
              data: {
                lastAccessAt: new Date(),
                accessCount: { increment: 1 },
              },
            })
            .catch(() => {});
        }
        // Fremder/ungültiger Token → kein Fehler, als anonym behandeln.
        // Das verhindert Token-Enumeration: jeder Versuch sieht aus wie
        // ein normaler Visitor-Aufruf.
      }

      // 2. Nicht-öffentliche Galerie: Ohne gültigen Freigabe-Link kein
      //    Zugang (der nackte Slug-Link reicht nicht).
      if (!gallery.publicAccess && !accessId) {
        return reply.status(403).send({ error: "access_required" });
      }

      // 3. Passwort prüfen. Ein gültiger Freigabe-Link umgeht das
      //    Galerie-Passwort (der Token ist bereits der Ausweis) — nur
      //    ein eigenes Link-Passwort gilt dann. Anonyme Besucher
      //    brauchen das Galerie-Passwort.
      const requiredHash = accessId ? linkPasswordHash : gallery.passwordHash;
      let passwordOk = !requiredHash;
      if (requiredHash) {
        if (!body.password) {
          return reply.status(401).send({ error: "password_required" });
        }
        passwordOk = await verifyPassword(requiredHash, body.password);
        if (!passwordOk) {
          await logEvent({
            tenantId: gallery.tenantId,
            actorType: "system",
            action: "share.unlock.failed",
            targetType: "gallery",
            targetId: gallery.id,
            payload: { reason: "bad_password" },
            ipAddress: req.ip,
          });
          return reply.status(401).send({ error: "invalid_password" });
        }
      }

      // Visitor-Cookie setzen. pwfp = Fingerabdruck des freigeschalteten
      // Passworts, damit eine spätere Passwort-Änderung das Cookie
      // ungültig macht.
      const token = createVisitorToken({
        gid: gallery.id,
        aid: accessId,
        pw: passwordOk,
        pwfp: requiredHash ? passwordFingerprint(requiredHash) : null,
      });
      reply.setCookie(visitorCookieName(gallery.id), token, {
        path: "/",
        httpOnly: true,
        sameSite: "lax",
        secure: req.protocol === "https",
        maxAge: 8 * 60 * 60, // 8h
      });

      await logEvent({
        tenantId: gallery.tenantId,
        actorType: accessId ? "access" : "system",
        actorId: accessId,
        action: "share.unlock",
        targetType: "gallery",
        targetId: gallery.id,
        payload: { hasAccessToken: !!accessId, hasPassword: !!gallery.passwordHash },
        ipAddress: req.ip,
      });

      return { ok: true, hasAccessToken: !!accessId };
    }
  );

  // -------------------------------------------------------------------------
  // GET /g/:slug/files — Files mit signierten Preview-URLs
  // -------------------------------------------------------------------------
  app.get<{ Params: { slug: string } }>(
    "/g/:slug/files",
    async (req, reply) => {
      const visitor = await loadVisitor(req);
      if (!visitor) {
        return reply
          .status(401)
          .send({ error: "unlock_required" });
      }

      // Sammelgalerie (#104): verknüpfte Dateien, in Link-Reihenfolge.
      const order = await collectionOrder(visitor.galleryId);
      const fileRows = await prisma.file.findMany({
        // Pending-Approval-Files (hochgeladen via UploadLink, vom
        // Studio-User noch nicht freigegeben) bleiben aus der
        // Customer-Galerie raus. Studio sieht sie weiterhin.
        where: visitorFilesWhere(visitor.galleryId),
        orderBy: FILE_ORDER_BY,
        select: {
          id: true,
          originalFilename: true,
          mimeType: true,
          sizeBytes: true,
          kind: true,
          width: true,
          height: true,
          pageCount: true,
          sortIndex: true,
          sectionId: true,
          takenAt: true,
          renditions: {
            select: {
              kind: true,
              storageKey: true,
              width: true,
              height: true,
              metadata: true,
              page: true,
            },
          },
        },
      });
      const files = applyCollectionOrder(fileRows, order);

      const galleryRow = await prisma.gallery.findUnique({
        where: { id: visitor.galleryId },
        select: {
          watermarkEnabled: true,
          downloadEnabled: true,
          customerTagFilterEnabled: true,
          customerLabelMode: true,
        },
      });
      // Dateiname nur ausliefern, wenn das Studio ihn dem Kunden auch
      // zeigen will — die Begruendung steht bei shouldExposeFilename().
      const exposeFilename = shouldExposeFilename(
        galleryRow?.customerLabelMode
      );
      const access = visitor.accessId
        ? await prisma.galleryAccess.findUnique({
            where: { id: visitor.accessId },
            select: {
              finalizedAt: true,
              canSelect: true,
              canComment: true,
              canDownload: true,
            },
          })
        : null;
      // Watermark wird ausgeliefert, wenn watermarkEnabled UND der Kunde
      // sowieso keinen Download bekommt (sonst hätten sie das Original).
      // Wie beim Download zählt neben dem galerieweiten Schalter das Recht
      // des Freigabe-Links.
      const mayDownload =
        !!galleryRow?.downloadEnabled &&
        (!visitor.accessId || !!access?.canDownload);
      const useWatermark = !!galleryRow?.watermarkEnabled && !mayDownload;
      // Tags nur durchreichen wenn der Studio das pro Galerie aktiviert
      // hat. Sonst bleiben FileTag-Joins komplett aus der Customer-Antwort
      // — auch wenn der File welche hat. Default: privacy by default.
      const tagMap = new Map<string, Array<{ id: string; name: string; color: string }>>();
      if (galleryRow?.customerTagFilterEnabled) {
        const tagRows = await prisma.fileTag.findMany({
          where: { fileId: { in: files.map((f) => f.id) } },
          select: {
            fileId: true,
            tag: { select: { id: true, name: true, color: true } },
          },
        });
        for (const r of tagRows) {
          const arr = tagMap.get(r.fileId) ?? [];
          arr.push(r.tag);
          tagMap.set(r.fileId, arr);
        }
      }

      // Signed URLs für thumb + preview + web. Wenn Watermark aktiv ist,
      // ersetzen wir die preview-/web-URLs durch die watermarked-Rendition.
      // Fehlt sie (noch), gibt es KEIN großes Bild, nie das saubere: die
      // URLs sind null und watermarkPending ist true. Der Worker zieht
      // fehlende Renditions nach. Videos werden nicht markiert.
      const items = await Promise.all(
        files.map(async (f, idx) => {
          const thumb = f.renditions.find(
            (r) => r.kind === "thumb" && r.page === 0
          );
          const preview = f.renditions.find(
            (r) => r.kind === "preview" && r.page === 0
          );
          const marked = useWatermark && f.kind !== "video";
          // Lightbox-Quelle einer Seite: watermarked, sonst web > preview
          const largeImage = (page: number) => {
            const find = (kind: string) =>
              f.renditions.find((r) => r.kind === kind && r.page === page);
            const clean = find("web") ?? find("preview");
            if (!marked) return { rendition: clean, pending: false };
            const watermarked = find("watermarked");
            return { rendition: watermarked, pending: !watermarked && !!clean };
          };
          const hls = f.renditions.find((r) => r.kind === "hls");
          const sprite = f.renditions.find((r) => r.kind === "sprite");

          const hlsUrl = hls
            ? `/api/v1/g/${req.params.slug}/files/${f.id}/hls/master.m3u8`
            : null;

          const lightbox = largeImage(0);
          const previewRendition = marked ? lightbox.rendition : preview;

          // Sprite-Sheet zum Scrubbing — nur bei Videos, nur wenn der
          // Worker das tatsächlich erstellt hat (kurze Videos haben keins).
          const spritePayload =
            f.kind === "video" && sprite && sprite.metadata
              ? {
                  url: await presignGet({ key: sprite.storageKey }),
                  ...(sprite.metadata as {
                    interval: number;
                    cols: number;
                    rows: number;
                    tileWidth: number;
                    tileHeight: number;
                    frames: number;
                  }),
                }
              : null;

          const pages =
            f.pageCount && f.pageCount > 1
              ? await Promise.all(
                  Array.from({ length: f.pageCount }, async (_, p) => {
                    const pt = f.renditions.find(
                      (r) => r.kind === "thumb" && r.page === p
                    );
                    const pw = largeImage(p);
                    return {
                      page: p,
                      thumbUrl: pt
                        ? await presignGet({ key: pt.storageKey })
                        : null,
                      webUrl: pw.rendition
                        ? await presignGet({ key: pw.rendition.storageKey })
                        : null,
                      watermarkPending: pw.pending,
                    };
                  })
                )
              : undefined;
          return {
            id: f.id,
            filename: exposeFilename ? f.originalFilename : null,
            // 1-basierte Position in der GALERIE-Reihenfolge (sortIndex),
            // nicht in der gerade angezeigten Liste. Bleibt damit stabil,
            // wenn der Kunde filtert oder umsortiert — eine Nummer, die
            // beim Zurueckfragen wandert, waere schlimmer als keine.
            labelIndex: idx + 1,
            mimeType: f.mimeType,
            sizeBytes: Number(f.sizeBytes),
            kind: f.kind,
            width: f.width,
            height: f.height,
            // Abschnitte gehören zur Quellgalerie, nicht zur Sammelgalerie.
            sectionId: order ? null : f.sectionId,
            // Aufnahmezeitpunkt aus EXIF (oder null, wenn keine EXIF-Daten /
            // noch nicht extrahiert). Nur fürs kundenseitige Sortieren nach
            // Aufnahmedatum — beeinflusst die gespeicherte Reihenfolge nicht.
            takenAt: f.takenAt ? f.takenAt.toISOString() : null,
            thumbUrl: thumb
              ? await presignGet({ key: thumb.storageKey })
              : null,
            previewUrl: previewRendition
              ? await presignGet({ key: previewRendition.storageKey })
              : null,
            webUrl: lightbox.rendition
              ? await presignGet({ key: lightbox.rendition.storageKey })
              : null,
            // true: the marked version is still missing, so there is no
            // large image to show yet.
            watermarkPending: lightbox.pending,
            hlsUrl,
            sprite: spritePayload,
            pageCount: f.pageCount,
            pages,
            previewWidth: preview?.width ?? null,
            previewHeight: preview?.height ?? null,
            // Tags nur wenn customerTagFilterEnabled — sonst leer/undefined.
            // Frontend pruefe customerTagFilterEnabled aus dem Gallery-
            // Endpoint und rendert die Filter-Bar nur entsprechend.
            tags: tagMap.get(f.id) ?? [],
          };
        })
      );

      // Auswahl + Kommentare des aktuellen Visitors mitliefern, damit
      // das Frontend den State direkt anzeigen kann (Like, Color, Rating).
      let mySelections: Record<
        string,
        { color: string | null; rating: number | null; liked: boolean }
      > = {};
      let finalizedAt: Date | null = null;
      // canSelect signalisiert dem Frontend, ob es Auswahl-UI überhaupt
      // anzeigen soll. False für anonyme Visitor (kein Access-Token) oder
      // wenn der Access-Token zwar gültig, aber `canSelect=false` im
      // GalleryAccess-Eintrag gesetzt ist (z.B. nur-Anschauen-Link). Ohne
      // dieses Flag wäre ein Like-Klick eine 403-Falle und der Kunde
      // wüsste nicht warum nichts gespeichert wird — siehe Bugreport
      // "Markierungen verschwinden nach Reload".
      let canSelect = false;
      // canComment analog: Kommentar-/Markieren-Editor nur zeigen, wenn
      // POST /comments auch durchgeht (braucht accessId + canComment).
      // Anonyme Besucher (nackte URL, nur Galerie-Passwort) dürfen
      // Kommentare lesen, aber nicht schreiben — sonst 403 (#78).
      let canComment = false;
      // Datei-IDs, auf denen DIESER Visitor eigenes Feedback (Kommentar
      // oder Markierung) hinterlassen hat — fürs dezente Grid-Icon. Nur
      // eigene (accessId-gebunden); Studio-Kommentare bleiben außen vor.
      let myCommentFileIds: string[] = [];
      if (visitor.accessId) {
        const selections = await prisma.selection.findMany({
          where: { accessId: visitor.accessId },
          select: { fileId: true, color: true, rating: true, liked: true },
        });
        mySelections = Object.fromEntries(
          selections.map((s) => [
            s.fileId,
            { color: s.color, rating: s.rating, liked: s.liked },
          ])
        );
        const myComments = await prisma.comment.findMany({
          where: { accessId: visitor.accessId, galleryId: visitor.galleryId },
          select: { fileId: true },
          distinct: ["fileId"],
        });
        myCommentFileIds = myComments.map((c) => c.fileId);
        finalizedAt = access?.finalizedAt ?? null;
        canSelect = access?.canSelect ?? false;
        canComment = access?.canComment ?? false;
      }

      return {
        files: items,
        mySelections,
        myCommentFileIds,
        finalizedAt,
        canSelect,
        canComment,
      };
    }
  );

  // -------------------------------------------------------------------------
  // GET /g/:slug/files/:fileId/download?variant=original|web
  // -------------------------------------------------------------------------
  // Kunden-Download eines einzelnen Files. Variant entscheidet, ob das
  // Original oder die Web-Rendition (2560px webp) ausgeliefert wird.
  // Default "original" wegen Rückwärtskompatibilität — alter UI-Code
  // ohne ?variant-Param funktioniert weiter, sofern downloadOriginalsEnabled.
  app.get<{
    Params: { slug: string; fileId: string };
    Querystring: { variant?: string };
  }>(
    "/g/:slug/files/:fileId/download",
    async (req, reply) => {
      const visitor = await loadVisitor(req);
      if (!visitor) {
        return reply
          .status(401)
          .send({ error: "unlock_required" });
      }

      const gallery = await prisma.gallery.findUnique({
        where: { id: visitor.galleryId },
        select: {
          id: true,
          downloadEnabled: true,
          downloadOriginalsEnabled: true,
          downloadWebEnabled: true,
          tenantId: true,
        },
      });
      if (!gallery || !gallery.downloadEnabled) {
        return reply.status(403).send({ error: "downloads_disabled" });
      }

      // Pro-Link-Recht: Wer über einen Freigabe-Link kommt, darf nur
      // herunterladen, wenn dieser Link canDownload=true hat. Anonyme
      // Besucher gehen über den galerieweiten Schalter (oben).
      if (visitor.accessId) {
        const access = await prisma.galleryAccess.findUnique({
          where: { id: visitor.accessId },
          select: { canDownload: true },
        });
        if (!access?.canDownload) {
          return reply.status(403).send({ error: "downloads_disabled" });
        }
      }

      const variant = parseDownloadVariant(req.query.variant);
      const refusal = downloadVariantRefusal(gallery, variant);
      if (refusal) return reply.status(403).send({ error: refusal });

      const file = await prisma.file.findFirst({
        // Auch Dateien, auf die eine Sammelgalerie verweist (#104); nur
        // sichtbare, wie in der Dateiliste.
        where: visitorFileWhere(gallery.id, req.params.fileId),
        select: {
          id: true,
          kind: true,
          storageKey: true,
          originalFilename: true,
          mimeType: true,
          sizeBytes: true,
          renditions: {
            // Bei Bildern: web_jpeg/web (JPEG/WebP-Großformat).
            // Bei Videos: video_mp4 (standalone Web-MP4).
            // Wir holen alle drei, wählen unten je nach file.kind.
            where: { kind: { in: ["web_jpeg", "web", "video_mp4"] } },
            select: { kind: true, storageKey: true, format: true },
          },
        },
      });
      if (!file) return reply.status(404).send({ error: "not_found" });

      // Storage-Key + Dateiname je nach Variant über den geteilten
      // Resolver (siehe resolveDownloadTarget oben). Bei "web" hängt der
      // Resolver _web ans Filename und passt die Extension an das gelieferte
      // Format an — damit klar ist, was der Kunde bekommt, und damit es nicht
      // die Original-Datei im Download-Ordner überschreibt.
      const target = resolveDownloadTarget(
        file,
        variant,
        gallery.downloadOriginalsEnabled
      );
      if (!target.ok) {
        return reply.status(target.status).send({ error: target.error });
      }
      const { storageKey, filename: downloadFilename, bytes } = target;

      const url = await presignGet({
        key: storageKey,
        responseContentDisposition: contentDisposition("attachment", downloadFilename),
      });

      // Audit — wir loggen den Variant nicht extra (würde DownloadLog-Schema
      // erweitern); kind=single bleibt wie bisher
      await prisma.downloadLog
        .create({
          data: {
            galleryId: gallery.id,
            fileId: file.id,
            kind: "single",
            ipAddress: req.ip,
            userAgent: req.headers["user-agent"]?.slice(0, 500) ?? null,
            bytes,
          },
        })
        .catch(() => {});

      return reply.redirect(url);
    }
  );

  // ---------------------------------------------------------------------------
  // GET /g/:slug/files/:fileId/blob?variant=original|web
  // ---------------------------------------------------------------------------
  // Wie /download, aber die API streamt die Bytes SELBST zurück (200 statt
  // 302-Redirect auf eine presigned Storage-URL). Gebraucht für den Web-Share-
  // Flow auf iOS: dort lädt das Frontend die Datei per fetch() und reicht sie
  // an navigator.share({ files }) weiter, damit der Kunde sie über das native
  // Teilen-Sheet direkt in die Foto-App sichern kann (statt in "Dateien").
  //
  // Ein cross-origin-fetch auf die presigned Storage-URL scheitert mangels
  // CORS-Header am Bucket — deshalb dieser Proxy über die API, die bereits
  // CORS für die Frontend-Origin macht. Bewusst NUR für Einzeldateien; ZIPs
  // laufen weiter über den presigned Redirect.
  //
  // Permission-Checks sind identisch zum /download-Endpoint.
  app.get<{
    Params: { slug: string; fileId: string };
    Querystring: { variant?: string };
  }>(
    "/g/:slug/files/:fileId/blob",
    async (req, reply) => {
      const visitor = await loadVisitor(req);
      if (!visitor) {
        return reply.status(401).send({ error: "unlock_required" });
      }

      const gallery = await prisma.gallery.findUnique({
        where: { id: visitor.galleryId },
        select: {
          id: true,
          downloadEnabled: true,
          downloadOriginalsEnabled: true,
          downloadWebEnabled: true,
          tenantId: true,
        },
      });
      if (!gallery || !gallery.downloadEnabled) {
        return reply.status(403).send({ error: "downloads_disabled" });
      }

      if (visitor.accessId) {
        const access = await prisma.galleryAccess.findUnique({
          where: { id: visitor.accessId },
          select: { canDownload: true },
        });
        if (!access?.canDownload) {
          return reply.status(403).send({ error: "downloads_disabled" });
        }
      }

      const variant = parseDownloadVariant(req.query.variant);
      const refusal = downloadVariantRefusal(gallery, variant);
      if (refusal) return reply.status(403).send({ error: refusal });

      const file = await prisma.file.findFirst({
        // Auch Dateien, auf die eine Sammelgalerie verweist (#104); nur
        // sichtbare, wie in der Dateiliste.
        where: visitorFileWhere(gallery.id, req.params.fileId),
        select: {
          id: true,
          kind: true,
          storageKey: true,
          originalFilename: true,
          mimeType: true,
          sizeBytes: true,
          renditions: {
            where: { kind: { in: ["web_jpeg", "web", "video_mp4"] } },
            select: { kind: true, storageKey: true, format: true },
          },
        },
      });
      if (!file) return reply.status(404).send({ error: "not_found" });

      const target = resolveDownloadTarget(
        file,
        variant,
        gallery.downloadOriginalsEnabled
      );
      if (!target.ok) {
        return reply.status(target.status).send({ error: target.error });
      }

      let obj: Awaited<ReturnType<typeof getObjectStream>>;
      try {
        obj = await getObjectStream(target.storageKey);
      } catch (err) {
        req.log.error({ err, key: target.storageKey }, "blob stream failed");
        return reply.status(502).send({ error: "storage_unavailable" });
      }

      // Audit — analog zum /download-Endpoint als single zählen. Auf iOS wird
      // NUR dieser Endpoint getroffen (kein zusätzlicher /download), also kein
      // Doppelzählen.
      await prisma.downloadLog
        .create({
          data: {
            galleryId: gallery.id,
            fileId: file.id,
            kind: "single",
            ipAddress: req.ip,
            userAgent: req.headers["user-agent"]?.slice(0, 500) ?? null,
            bytes: target.bytes,
          },
        })
        .catch(() => {});

      // Type and disposition come from the served file name only, never
      // from the type stored with the object: the uploader chose that, and
      // this response comes from the studio's origin. Inert media stays
      // inline (the iOS share flow reads blob.type); anything else is an
      // octet-stream attachment. See services/served-content-type.ts.
      setServedFileHeaders(reply, target.filename);
      if (obj.contentLength) {
        reply.header("Content-Length", String(obj.contentLength));
      }
      // Privat cachen — presigned-frei, aber Inhalt ist kundenspezifisch.
      reply.header("Cache-Control", "private, max-age=0, no-store");
      return reply.send(obj.body);
    }
  );

  // ---------------------------------------------------------------------------
  // POST /galleries/:id/assets/presign — Logo / Hero-Upload vorbereiten
  // ---------------------------------------------------------------------------
  // Studio-Client uploadet Header-Assets (Event-Logo, Hero-Bild) UND
  // optional Slideshow-Musik direkt zu S3. Diese Route gibt eine
  // kurzlebige PUT-URL zurück und den späteren Storage-Key, den der
  // Client beim PATCH der Galerie als eventLogoUrl/heroUrl/
  // slideshowAudioUrl einträgt.
  //
  // Limits (services/header-assets.ts), hier und beim PATCH geprüft:
  //   logo, hero  → image/*, max 10 MB
  //   audio       → audio/*, max 30 MB (3-5 min MP3 ist meist <10 MB,
  //                 längere Tracks knapp drüber)
  app.post<{
    Params: { id: string };
    Body: {
      kind: "logo" | "hero" | "audio";
      contentType: string;
      contentLength: number;
    };
  }>("/galleries/:id/assets/presign", async (req, reply) => {
    const s = req.requireAuth();

    const schema = z.object({
      kind: z.enum(["logo", "hero", "audio"]),
      contentType: z.string().min(1).max(100),
      contentLength: z.number().int().positive(),
    });
    const body = schema.parse(req.body);

    // Pro Asset-Kind separate Validation. Wir machen das hier statt
    // im zod-Schema, damit die Fehlermeldung passt.
    //
    // The declared type picks the key's extension from an allowlist. That
    // is defence in depth, not the protection: a presigned PUT does not
    // sign content-type, so the client can still store any type. What a
    // browser gets is decided by presignGet from the key's extension.
    const ext = (body.kind === "audio" ? GALLERY_AUDIO_EXT : GALLERY_IMAGE_EXT).get(
      body.contentType
    );
    if (body.kind === "audio") {
      if (!ext) {
        return reply.status(400).send({
          error: "must be audio/*",
          message: "Accepted audio formats: MP3, M4A, AAC, OGG, Opus, WebM, WAV, FLAC, AIFF.",
        });
      }
    } else {
      if (!ext) {
        return reply.status(400).send({
          error: "must be image/*",
          message: "Accepted image formats: JPEG, PNG, WebP, GIF, AVIF, HEIC, HEIF, TIFF, BMP, ICO, SVG.",
        });
      }
    }

    const gallery = await prisma.gallery.findFirst({
      where: {
        id: req.params.id,
        tenantId: req.tenantId,
        ...galleryAccessWhere(s),
      },
      select: { id: true, tenantId: true },
    });
    if (!gallery) return reply.status(404).send({ error: "not_found" });

    const prefix = galleryAssetPrefix(gallery.tenantId, gallery.id);
    const refused = await checkHeaderAssetUpload(
      gallery.tenantId,
      prefix,
      body.kind,
      body.contentLength
    );
    if (refused) return reply.status(refused.status).send(refused.body);

    // Storage-Key-Schema:
    //   t/<tenant>/galleries/<gallery>/assets/<kind>-<rand>.<ext>
    // Die Random-Komponente verhindert Browser-Cache-Probleme nach
    // Re-Upload (alte URL ist tot, neue lebt — kein "alter Cache zeigt
    // altes Logo"-Effekt).
    const rand = randomBytes(8).toString("hex");
    const storageKey = `${prefix}${body.kind}-${rand}.${ext}`;

    const uploadUrl = await presignPut({
      key: storageKey,
      contentType: body.contentType,
      contentLength: body.contentLength,
      ttlSeconds: 900, // 15 Minuten
    });

    return {
      uploadUrl,
      storageKey,
    };
  });

  // ---------------------------------------------------------------------------
  // GET /g/:slug/assets/:kind — Customer-Asset abrufen (Logo / Hero-Upload)
  // ---------------------------------------------------------------------------
  // Public-Endpoint für Header-Assets, die NICHT aus der File-Tabelle
  // kommen (also: Event-Logo + Hero-Upload). Hero-aus-Galerie nutzt
  // weiter den File-Rendition-Pfad.
  //
  // Liefert einen Redirect auf eine kurzlebige Presigned-GET-URL. Wir
  // signieren nicht den storageKey direkt zum Public-Cache, damit
  // wir später Asset-Caching/CDN dazwischenschalten können ohne die
  // Customer-URLs zu ändern.
  //
  // The logo is part of the unlock screen. Header image and music need an
  // unlocked gallery; the header image also opens with the signature that
  // GET /g/:slug puts into the preview URL.
  app.get<{
    Params: { slug: string; kind: "logo" | "hero" | "audio" };
    Querystring: { preview?: string };
  }>(
    "/g/:slug/assets/:kind",
    async (req, reply) => {
      const gallery = await resolveGalleryBySlug(req, req.params.slug, {
        select: {
          status: true,
          expiresAt: true,
          eventLogoUrl: true,
          eventLogoSize: true,
          heroUrl: true,
          slideshowAudioUrl: true,
          id: true,
          tenantId: true,
          tenant: { select: { status: true } },
        },
      });
      if (!gallery || gallery.status !== "live") {
        return reply.status(404).send({ error: "not_found" });
      }
      if (!isTenantPubliclyVisible(gallery.tenant.status)) {
        return reply.status(503).send({ error: "tenant_unavailable" });
      }
      // The header editor in the studio shows the assets through this route,
      // whatever visitors may see.
      const forStudio = await studioCanOpen(req, gallery);
      if (!forStudio && (await isStudioArchived(gallery.tenantId))) {
        return reply.status(503).send({ error: "gallery_archived" });
      }
      if (!forStudio && gallery.expiresAt && gallery.expiresAt < new Date()) {
        return reply.status(410).send({ error: "expired" });
      }

      const key =
        req.params.kind === "logo"
          ? gallery.eventLogoUrl
          : req.params.kind === "hero"
          ? gallery.heroUrl
          : req.params.kind === "audio"
          ? gallery.slideshowAudioUrl
          : null;
      if (!key) return reply.status(404).send({ error: "not_set" });
      // Rows written before PATCH validated these keys may point anywhere in
      // the bucket or hold an external URL; never presign or redirect to
      // those.
      if (!isGalleryAssetRef(gallery.tenantId, gallery.id, key)) {
        return reply.status(404).send({ error: "not_found" });
      }
      const open =
        forStudio ||
        req.params.kind === "logo" ||
        (req.params.kind === "hero" &&
          isHeroPreviewSignature(req.query.preview, gallery.id, key)) ||
        (await loadVisitor(req)) !== null;
      if (!open) return reply.status(401).send({ error: "unlock_required" });

      const url = await presignGet({
        key,
        ttlSeconds: 60 * 15, // 15 Min reicht für Page-Load + Asset-Time
      });
      // Browser-Cache: Asset ändert sich selten, also 5 Min cachen lassen.
      // Nicht länger weil Presigned-URLs nach 15 Min eh tot sind.
      reply.header("Cache-Control", "private, max-age=300");
      return reply.redirect(url);
    }
  );

  // ===================================================================
  // Galerie-Freigabe (Collaborators) — granulare Sichtbarkeit
  // Wer Zugriff auf die Galerie hat, darf auch die Freigabe verwalten.
  // ===================================================================

  // GET /galleries/:id/collaborators — Team-Mitglieder + Freigabe-Status
  app.get<{ Params: { id: string } }>(
    "/galleries/:id/collaborators",
    async (req, reply) => {
      const s = req.requireAuth();
      const gallery = await prisma.gallery.findFirst({
        where: {
          id: req.params.id,
          tenantId: req.tenantId,
          ...galleryAccessWhere(s),
        },
        select: { id: true, ownerId: true },
      });
      if (!gallery) return reply.status(404).send({ error: "not_found" });

      const [members, collabs] = await Promise.all([
        prisma.user.findMany({
          where: { tenantId: req.tenantId, status: "active" },
          select: { id: true, name: true, email: true, role: true },
          orderBy: [{ role: "asc" }, { createdAt: "asc" }],
        }),
        prisma.galleryCollaborator.findMany({
          where: { galleryId: gallery.id },
          select: { userId: true },
        }),
      ]);
      const sharedIds = new Set(collabs.map((c) => c.userId));
      return {
        ownerId: gallery.ownerId,
        members: members.map((m) => ({
          id: m.id,
          name: m.name,
          email: m.email,
          role: m.role,
          // Ersteller und Studio-Owner haben immer Zugriff (nicht abwählbar)
          alwaysHasAccess: m.id === gallery.ownerId || m.role === "owner",
          isCreator: m.id === gallery.ownerId,
          shared: sharedIds.has(m.id),
        })),
      };
    }
  );

  // POST /galleries/:id/collaborators { userId } — Galerie freigeben
  app.post<{ Params: { id: string }; Body: { userId?: string } }>(
    "/galleries/:id/collaborators",
    async (req, reply) => {
      const s = req.requireAuth();
      const userId = (req.body?.userId || "").trim();
      if (!userId) return reply.status(400).send({ error: "userId_required" });
      const gallery = await prisma.gallery.findFirst({
        where: {
          id: req.params.id,
          tenantId: req.tenantId,
          ...galleryAccessWhere(s),
        },
        select: { id: true, ownerId: true },
      });
      if (!gallery) return reply.status(404).send({ error: "not_found" });
      // Ziel-User muss zum selben Studio gehören
      const target = await prisma.user.findFirst({
        where: { id: userId, tenantId: req.tenantId },
        select: { id: true },
      });
      if (!target) return reply.status(404).send({ error: "user_not_found" });
      // Ersteller hat ohnehin Zugriff — kein Eintrag nötig
      if (userId === gallery.ownerId) {
        return { ok: true, alreadyHasAccess: true };
      }
      await prisma.galleryCollaborator.upsert({
        where: { galleryId_userId: { galleryId: gallery.id, userId } },
        create: { galleryId: gallery.id, userId, addedById: s.user.id },
        update: {},
      });
      return { ok: true };
    }
  );

  // DELETE /galleries/:id/collaborators/:userId — Freigabe entfernen
  app.delete<{ Params: { id: string; userId: string } }>(
    "/galleries/:id/collaborators/:userId",
    async (req, reply) => {
      const s = req.requireAuth();
      const gallery = await prisma.gallery.findFirst({
        where: {
          id: req.params.id,
          tenantId: req.tenantId,
          ...galleryAccessWhere(s),
        },
        select: { id: true },
      });
      if (!gallery) return reply.status(404).send({ error: "not_found" });
      await prisma.galleryCollaborator.deleteMany({
        where: { galleryId: gallery.id, userId: req.params.userId },
      });
      return { ok: true };
    }
  );
}
