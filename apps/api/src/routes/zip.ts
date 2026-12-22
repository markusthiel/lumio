/**
 * Lumio API — ZIP Download Routes
 *
 * Kunden-seitig:
 *   POST /g/:slug/download/zip            — ZIP der ganzen Galerie anfordern
 *   POST /g/:slug/download/selection      — ZIP der eigenen Auswahl (Likes
 *                                            + Picks aus Collaboration-Mode)
 *   POST /g/:slug/download/picked         — ZIP einer ad-hoc-Auswahl, IDs
 *                                            kommen vom Client (Warenkorb-
 *                                            Modus, funktioniert in jedem
 *                                            Galerie-Mode)
 *   GET  /g/:slug/download/zip/:zipId     — Status pollen oder zum Download-URL redirecten
 *
 * Studio-seitig:
 *   POST /galleries/:id/download/zip      — ZIP der ganzen Galerie anfordern
 *   GET  /galleries/:id/download/zip/:zipId
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { galleryFilesWhere, visitorFilesWhere } from "../lib/gallery-files.js";
import { prisma } from "../db.js";
import { contentDisposition } from "../lib/filename.js";
import { presignGet } from "../services/storage.js";
import { requestZipDownload, TooManyZipRequestsError } from "../services/zip.js";
import { notifyZipReadyOnce } from "../services/notifier.js";
import { loadVisitor } from "./galleries.js";
import { galleryAccessWhere } from "../lib/gallery-access.js";
import { downloadVariantRefusal, parseDownloadVariant } from "../services/download-policy.js";

// ZIP-Downloads sind potenziell riesig und laufen bei Kunden auch über
// langsame Leitungen. Die presigned Download-URL muss lange genug gültig
// sein, damit ein unterbrochener Download vom Browser (Range-Request)
// wieder aufgenommen werden kann — der globale 1h-Default reicht dafür
// nicht. Optional per Env überschreibbar; Default 24h.
const ZIP_DOWNLOAD_TTL_SECONDS = (() => {
  const raw = Number(process.env.ZIP_DOWNLOAD_TTL_SECONDS);
  return Number.isFinite(raw) && raw > 0 ? raw : 24 * 60 * 60;
})();

/** Per client and route, for the routes on which a customer starts a ZIP of
 *  selected files. Guests of one event may share an address, so it is not
 *  strict; the number of builds is capped in services/zip.ts. Not for the
 *  whole gallery: all visitors share that ZIP, so a limit would only turn
 *  guests on the same Wi-Fi away. */
export const CUSTOMER_ZIP_RATE_LIMIT = {
  max: 30,
  timeWindow: "1 minute",
  errorResponseBuilder: () => new TooManyZipRequestsError(),
};

/** Dateiname für ein Teil-ZIP im Content-Disposition-Header. Nutzt den
 *  Sektions-Namen (label) wenn vorhanden, sonst "teil-N". Auf unkritische
 *  Zeichen reduziert, damit der Header nicht bricht. */
function zipPartFilename(
  zipId: string,
  partIndex: number,
  label: string | null
): string {
  const base =
    (label ?? `teil-${partIndex}`)
      .replace(/["\\\r\n]/g, "")
      .replace(/[/]/g, "-")
      .trim() || `teil-${partIndex}`;
  return `lumio-${zipId.slice(0, 8)}-${base}.zip`;
}

/** Status for the polling clients. An invalidated ZIP ("expired") will not
 *  be finished any more; clients stop polling on "failed" and offer to
 *  start again, with the reason as a code (apiError.zipOutdated). */
function publicZipStatus(zip: { status: string; errorMessage: string | null }) {
  return zip.status === "expired"
    ? { status: "failed", errorMessage: "zip_outdated" }
    : { status: zip.status, errorMessage: zip.errorMessage };
}

export async function registerZipRoutes(app: FastifyInstance) {
  // -------------------------------------------------------------------------
  // POST /g/:slug/download/zip?variant=original|web  — ganze Galerie
  // -------------------------------------------------------------------------
  app.post<{
    Params: { slug: string };
    Querystring: { variant?: string };
  }>(
    "/g/:slug/download/zip",
    async (req, reply) => {
      const visitor = await loadVisitor(req);
      if (!visitor) {
        return reply.status(401).send({ error: "unlock_required" });
      }

      const gallery = await prisma.gallery.findUnique({
        where: { id: visitor.galleryId },
        select: {
          id: true,
          tenantId: true,
          downloadEnabled: true,
          downloadOriginalsEnabled: true,
          downloadWebEnabled: true,
        },
      });
      if (!gallery || !gallery.downloadEnabled) {
        return reply.status(403).send({ error: "downloads_disabled" });
      }

      // Pro-Link-Recht: Token-Inhaber duerfen nur mit canDownload=true.
      if (visitor.accessId) {
        const acc = await prisma.galleryAccess.findUnique({
          where: { id: visitor.accessId },
          select: { canDownload: true },
        });
        if (!acc?.canDownload) {
          return reply.status(403).send({ error: "downloads_disabled" });
        }
      }

      // Variant validieren + Permission-Check
      const variant = parseDownloadVariant(req.query.variant);
      const refusal = downloadVariantRefusal(gallery, variant);
      if (refusal) return reply.status(403).send({ error: refusal });

      const zipDownload = await requestZipDownload({
        tenantId: gallery.tenantId,
        galleryId: gallery.id,
        accessId: null, // öffentlich/anonym → keine Auswahl-Zuordnung
        source: "customer",
        clientIp: req.ip,
        fileIds: null, // alle
        label: variant === "web" ? "all_web" : "all",
        variant,
      });

      return reply.status(202).send({
        id: zipDownload.id,
        status: zipDownload.status,
      });
    }
  );

  // -------------------------------------------------------------------------
  // POST /g/:slug/download/selection?variant=original|web — Auswahl
  // -------------------------------------------------------------------------
  app.post<{
    Params: { slug: string };
    Querystring: { variant?: string };
  }>(
    "/g/:slug/download/selection",
    { config: { rateLimit: CUSTOMER_ZIP_RATE_LIMIT } },
    async (req, reply) => {
      const visitor = await loadVisitor(req);
      if (!visitor) {
        return reply.status(401).send({ error: "unlock_required" });
      }
      if (!visitor.accessId) {
        return reply
          .status(403)
          .send({ error: "access_token_required" });
      }

      const gallery = await prisma.gallery.findUnique({
        where: { id: visitor.galleryId },
        select: {
          id: true,
          tenantId: true,
          downloadEnabled: true,
          downloadOriginalsEnabled: true,
          downloadWebEnabled: true,
        },
      });
      if (!gallery || !gallery.downloadEnabled) {
        return reply.status(403).send({ error: "downloads_disabled" });
      }

      // Pro-Link-Recht: Token-Inhaber duerfen nur mit canDownload=true.
      if (visitor.accessId) {
        const acc = await prisma.galleryAccess.findUnique({
          where: { id: visitor.accessId },
          select: { canDownload: true },
        });
        if (!acc?.canDownload) {
          return reply.status(403).send({ error: "downloads_disabled" });
        }
      }

      const variant = parseDownloadVariant(req.query.variant);
      const refusal = downloadVariantRefusal(gallery, variant);
      if (refusal) return reply.status(403).send({ error: refusal });

      // Auswahl des Visitors holen — alle liked oder picked
      const selections = await prisma.selection.findMany({
        where: {
          accessId: visitor.accessId,
          OR: [{ liked: true }, { status: "pick" }],
          file: visitorFilesWhere(gallery.id),
        },
        select: { fileId: true },
      });
      if (selections.length === 0) {
        return reply
          .status(400)
          .send({ error: "no_selection", message: "Keine Auswahl getroffen." });
      }

      const fileIds = selections.map((s) => s.fileId);
      const zipDownload = await requestZipDownload({
        tenantId: gallery.tenantId,
        galleryId: gallery.id,
        accessId: visitor.accessId,
        source: "customer",
        clientIp: req.ip,
        fileIds,
        label: `selection_${visitor.accessId.slice(0, 8)}${
          variant === "web" ? "_web" : ""
        }`,
        variant,
      });

      return reply.status(202).send({
        id: zipDownload.id,
        status: zipDownload.status,
        fileCount: fileIds.length,
      });
    }
  );

  // -------------------------------------------------------------------------
  // POST /g/:slug/download/picked  — ad-hoc-Warenkorb-Download
  // -------------------------------------------------------------------------
  // Funktioniert in allen Galerie-Modes (auch presentation). Im Gegensatz
  // zu /selection wird die Auswahl NICHT in der Selection-Tabelle
  // gespeichert — der Client hält sie in localStorage und schickt die
  // File-IDs frisch mit jedem Download-Request. Das ist saubere
  // Trennung: Likes/Picks aus dem Collaboration-Mode sind
  // "Photograph-Feedback", picked-Downloads sind ein Customer-
  // Warenkorb ohne Persistenz im Backend.
  app.post<{
    Params: { slug: string };
    Querystring: { variant?: string };
    Body: unknown;
  }>(
    "/g/:slug/download/picked",
    { config: { rateLimit: CUSTOMER_ZIP_RATE_LIMIT } },
    async (req, reply) => {
      const visitor = await loadVisitor(req);
      if (!visitor) {
        return reply.status(401).send({ error: "unlock_required" });
      }

      const gallery = await prisma.gallery.findUnique({
        where: { id: visitor.galleryId },
        select: {
          id: true,
          tenantId: true,
          downloadEnabled: true,
          downloadOriginalsEnabled: true,
          downloadWebEnabled: true,
        },
      });
      if (!gallery || !gallery.downloadEnabled) {
        return reply.status(403).send({ error: "downloads_disabled" });
      }

      // Pro-Link-Recht: Token-Inhaber duerfen nur mit canDownload=true.
      if (visitor.accessId) {
        const acc = await prisma.galleryAccess.findUnique({
          where: { id: visitor.accessId },
          select: { canDownload: true },
        });
        if (!acc?.canDownload) {
          return reply.status(403).send({ error: "downloads_disabled" });
        }
      }

      const variant = parseDownloadVariant(req.query.variant);
      const refusal = downloadVariantRefusal(gallery, variant);
      if (refusal) return reply.status(403).send({ error: refusal });

      // File-IDs aus Body. Max 500 — eine ZIP-Anfrage mit 500 Files
      // ist schon ein 5-10-GB-Job, mehr macht beim Streamen über
      // HTTP keinen Spaß mehr.
      const bodySchema = z.object({
        fileIds: z.array(z.string().uuid()).min(1).max(500),
      });
      const body = bodySchema.safeParse(req.body);
      if (!body.success) {
        return reply
          .status(400)
          .send({ error: "invalid_body", issues: body.error.flatten() });
      }

      // Permission-Check: alle IDs müssen zu DIESER Galerie gehören
      // und für Besucher sichtbar sein. Wer fremde File-IDs einschmuggelt landet hier
      // — und kriegt sie einfach nicht. Wir filtern statt zu
      // rejecten, weil der Client zwischen "stale localStorage mit
      // gelöschtem File" und "Angriff" nicht unterscheiden kann.
      const valid = await prisma.file.findMany({
        where: {
          id: { in: body.data.fileIds },
          ...visitorFilesWhere(gallery.id),
        },
        select: { id: true },
      });
      const validIds = valid.map((f) => f.id);
      if (validIds.length === 0) {
        return reply
          .status(400)
          .send({ error: "no_valid_files", message: "Keine gültigen Files in der Auswahl." });
      }

      // Label aus den ersten File-IDs hashen — dedupliziert dieselbe
      // Auswahl, sodass derselbe Customer beim erneuten Klick keine
      // neue ZIP baut. requestZipDownload macht das schon via
      // fileIdsHash; das Label ist nur für Anzeige in der DB.
      // accessId kann null sein (presentation-Mode ohne Token) —
      // dann ist der Cache-Hit pro Galerie+IDs+Variant, was bei
      // Sharing-Cache-Effekten genau richtig ist.
      const zipDownload = await requestZipDownload({
        tenantId: gallery.tenantId,
        galleryId: gallery.id,
        accessId: visitor.accessId ?? null,
        source: "customer",
        clientIp: req.ip,
        fileIds: validIds,
        label: `picked${variant === "web" ? "_web" : ""}`,
        variant,
      });

      return reply.status(202).send({
        id: zipDownload.id,
        status: zipDownload.status,
        fileCount: validIds.length,
        // Wenn der Client weniger Files zurückkriegt als er geschickt
        // hat, kann er die Auswahl im localStorage gerade bereinigen.
        requested: body.data.fileIds.length,
      });
    }
  );

  // -------------------------------------------------------------------------
  // POST /g/:slug/download/by-tags — Customer-side Tag-gefilterter ZIP
  // -------------------------------------------------------------------------
  // Pendant zum Studio-Endpoint, aber Customer-seitig: erfordert
  // unlocked Visitor + customerTagFilterEnabled an der Galerie. Sonst
  // 403 — Tags-Sichtbarkeit ist pro Galerie gegated.
  //
  // Body: { tagIds: string[] } — mind. 1, max 20.
  // Querystring: ?variant=original|web (default original)
  app.post<{
    Params: { slug: string };
    Querystring: { variant?: string };
    Body: unknown;
  }>(
    "/g/:slug/download/by-tags",
    { config: { rateLimit: CUSTOMER_ZIP_RATE_LIMIT } },
    async (req, reply) => {
      const visitor = await loadVisitor(req);
      if (!visitor) {
        return reply.status(401).send({ error: "unlock_required" });
      }

      const gallery = await prisma.gallery.findUnique({
        where: { id: visitor.galleryId },
        select: {
          id: true,
          tenantId: true,
          downloadEnabled: true,
          downloadOriginalsEnabled: true,
          downloadWebEnabled: true,
          customerTagFilterEnabled: true,
        },
      });
      if (!gallery || !gallery.downloadEnabled) {
        return reply.status(403).send({ error: "downloads_disabled" });
      }

      // Pro-Link-Recht: Token-Inhaber duerfen nur mit canDownload=true.
      if (visitor.accessId) {
        const acc = await prisma.galleryAccess.findUnique({
          where: { id: visitor.accessId },
          select: { canDownload: true },
        });
        if (!acc?.canDownload) {
          return reply.status(403).send({ error: "downloads_disabled" });
        }
      }
      if (!gallery.customerTagFilterEnabled) {
        // Galerie hat den Tag-Filter fuer Kunden nicht aktiv. Wir geben
        // bewusst 403 zurueck (nicht 404), damit ein curiouser Aufruf
        // erkennt: 'das Feature gibt es, ist hier nur aus'.
        return reply
          .status(403)
          .send({ error: "tag_filter_disabled_for_gallery" });
      }

      const variant = parseDownloadVariant(req.query.variant);
      const refusal = downloadVariantRefusal(gallery, variant);
      if (refusal) return reply.status(403).send({ error: refusal });

      const bodySchema = z.object({
        tagIds: z.array(z.string().uuid()).min(1).max(20),
      });
      const body = bodySchema.safeParse(req.body);
      if (!body.success) {
        return reply
          .status(400)
          .send({ error: "invalid_body", issues: body.error.flatten() });
      }

      // UND-Filter: Files muessen ALLE ausgewaehlten Tags haben.
      // Identische Logik wie im Studio-Endpoint, plus zusaetzlich
      // publicVisibility=visible damit pending-Approval-Files
      // (Upload-Link-Uploads ohne Studio-Freigabe) draussen bleiben.
      const files = await prisma.file.findMany({
        where: {
          ...visitorFilesWhere(gallery.id),
          AND: body.data.tagIds.map((tagId) => ({
            tags: { some: { tagId } },
          })),
        },
        select: { id: true },
      });
      if (files.length === 0) {
        return reply.status(400).send({
          error: "no_files_matching_filter",
          message: "Keine Bilder passen zum Filter.",
        });
      }

      const zipDownload = await requestZipDownload({
        tenantId: gallery.tenantId,
        galleryId: gallery.id,
        accessId: visitor.accessId ?? null,
        source: "customer",
        clientIp: req.ip,
        fileIds: files.map((f) => f.id),
        // Label: 'tags_<sorted-ids>' damit der Cache pro Filter-Auswahl
        // dedupliziert (zweiter Klick auf gleichen Filter → kein
        // erneuter ZIP-Build sofern noch nicht abgelaufen)
        label: `tags_${body.data.tagIds.slice().sort().join("_")}${variant === "web" ? "_web" : ""}`,
        variant,
      });

      return reply.status(202).send({
        id: zipDownload.id,
        status: zipDownload.status,
        fileCount: files.length,
      });
    }
  );

  // -------------------------------------------------------------------------
  // GET /g/:slug/download/zip/:zipId — Status oder Redirect
  // -------------------------------------------------------------------------
  app.get<{ Params: { slug: string; zipId: string } }>(
    "/g/:slug/download/zip/:zipId",
    async (req, reply) => {
      const visitor = await loadVisitor(req);
      if (!visitor) {
        return reply.status(401).send({ error: "unlock_required" });
      }

      const zip = await prisma.zipDownload.findFirst({
        where: {
          id: req.params.zipId,
          galleryId: visitor.galleryId,
        },
        select: {
          id: true,
          status: true,
          storageKey: true,
          sizeBytes: true,
          fileCount: true,
          accessId: true,
          source: true,
          variant: true,
          errorMessage: true,
          expiresAt: true,
          partCount: true,
          parts: {
            select: {
              partIndex: true,
              label: true,
              storageKey: true,
              sizeBytes: true,
              fileCount: true,
            },
            orderBy: { partIndex: "asc" },
          },
          gallery: {
            select: { downloadEnabled: true, downloadOriginalsEnabled: true, downloadWebEnabled: true },
          },
        },
      });
      if (!zip) return reply.status(404).send({ error: "not_found" });

      // Studio-Artefakte (Tag-Export, Print-Order-Bundle) sind über die
      // Kunden-Route nie lesbar, unabhängig von accessId/variant — sonst
      // kann eine durchgesickerte zipId Originale aus einer Galerie mit
      // deaktiviertem Original-Download zurückgeben. Siehe #45.
      if (zip.source !== "customer") {
        return reply.status(403).send({ error: "forbidden" });
      }

      // Wenn die ZIP einem Access-Token zugeordnet ist (Auswahl), darf nur
      // dieser Visitor sie sehen.
      if (zip.accessId && zip.accessId !== visitor.accessId) {
        return reply.status(403).send({ error: "forbidden" });
      }

      // Live geprüft statt nur zum Erstellzeitpunkt: falls das Studio
      // Downloads/Originale nach dem Erstellen dieser ZIP deaktiviert hat,
      // darf das spätere Polling/Redirect sie trotzdem nicht mehr ausliefern.
      if (!zip.gallery.downloadEnabled) {
        return reply.status(403).send({ error: "downloads_disabled" });
      }
      // The right of the share link, live as well (same check as when the
      // ZIP is requested).
      if (visitor.accessId) {
        const acc = await prisma.galleryAccess.findUnique({
          where: { id: visitor.accessId },
          select: { canDownload: true },
        });
        if (!acc?.canDownload) {
          return reply.status(403).send({ error: "downloads_disabled" });
        }
      }
      if (zip.variant === "original" || zip.variant === "web") {
        const refusal = downloadVariantRefusal(zip.gallery, zip.variant);
        if (refusal) return reply.status(403).send({ error: refusal });
      }

      // Wenn fertig und Download via Query-Param ?download=1: zum
      // Presigned URL umleiten. Sonst nur Status zurückgeben.
      const query = req.query as
        | { download?: string; part?: string }
        | undefined;
      const wantsDownload = query?.download === "1";
      const isMulti = zip.partCount >= 2;

      if (zip.status === "ready" && wantsDownload) {
        if (isMulti) {
          // Mehrteilig: konkreter Teil über ?part=N nötig.
          const partNum = Number(query?.part);
          const part = zip.parts.find((p) => p.partIndex === partNum);
          if (!part) {
            return reply.status(400).send({
              error: "part_required",
              parts: zip.parts.map((p) => ({
                index: p.partIndex,
                label: p.label,
                sizeBytes: p.sizeBytes ? Number(p.sizeBytes) : null,
                fileCount: p.fileCount,
              })),
            });
          }
          const url = await presignGet({
            key: part.storageKey,
            responseContentDisposition: contentDisposition("attachment", zipPartFilename(
              zip.id,
              part.partIndex,
              part.label
            )),
            ttlSeconds: ZIP_DOWNLOAD_TTL_SECONDS,
          });
          await prisma.downloadLog
            .create({
              data: {
                galleryId: visitor.galleryId,
                kind: "zip",
                ipAddress: req.ip,
                userAgent: req.headers["user-agent"]?.slice(0, 500) ?? null,
                bytes: part.sizeBytes,
              },
            })
            .catch(() => {});
          return reply.redirect(url);
        }

        if (zip.storageKey) {
          const url = await presignGet({
            key: zip.storageKey,
            responseContentDisposition: contentDisposition("attachment", `lumio-${zip.id.slice(
              0,
              8
            )}.zip`),
            ttlSeconds: ZIP_DOWNLOAD_TTL_SECONDS,
          });
          // Audit
          await prisma.downloadLog
            .create({
              data: {
                galleryId: visitor.galleryId,
                kind: "zip",
                ipAddress: req.ip,
                userAgent: req.headers["user-agent"]?.slice(0, 500) ?? null,
                bytes: zip.sizeBytes,
              },
            })
            .catch(() => {});
          return reply.redirect(url);
        }
      }

      // Lazy notify: erster Poll, der "ready" sieht und noch nicht
      // notifiziert wurde, löst die Mail aus. Idempotent über DB-Flag.
      if (zip.status === "ready") {
        void notifyZipReadyOnce({ zipDownloadId: zip.id });
      }

      return {
        id: zip.id,
        ...publicZipStatus(zip),
        fileCount: zip.fileCount,
        sizeBytes: zip.sizeBytes ? Number(zip.sizeBytes) : null,
        expiresAt: zip.expiresAt,
        partCount: zip.partCount,
        parts: isMulti
          ? zip.parts.map((p) => ({
              index: p.partIndex,
              label: p.label,
              sizeBytes: p.sizeBytes ? Number(p.sizeBytes) : null,
              fileCount: p.fileCount,
            }))
          : undefined,
      };
    }
  );

  // -------------------------------------------------------------------------
  // Studio: ZIP der ganzen Galerie (für Backup/Lieferung)
  // -------------------------------------------------------------------------
  // -------------------------------------------------------------------------
  // POST /galleries/:id/download/zip — Studio-seitige ZIP-Anfrage
  // -------------------------------------------------------------------------
  // Body (alles optional):
  //   variant: "original" | "web"  (default "original")
  //   tagIds:  string[]            wenn gesetzt: nur Files die ALLE diese
  //                                Tags haben (UND-Filter, analog zum
  //                                Studio-Galerie-Filter). Wenn leer oder
  //                                undefined: ganze Galerie.
  //
  // Use-Case: Studio kann ZIP einer Auswahl bauen ('alle Schwarzweiß-
  // Brautpaar-Fotos') und der Kundin per Mail-Link schicken — ohne dass
  // die Kundin selbst Tag-Filter sehen muss.
  app.post<{
    Params: { id: string };
    Body: {
      variant?: "original" | "web";
      tagIds?: string[];
    };
  }>(
    "/galleries/:id/download/zip",
    async (req, reply) => {
      const s = req.requireAuth();
      const gallery = await prisma.gallery.findFirst({
        where: {
          id: req.params.id,
          tenantId: req.tenantId,
          ...galleryAccessWhere(s),
        },
        select: { id: true, tenantId: true },
      });
      if (!gallery) return reply.status(404).send({ error: "not_found" });

      const body = req.body ?? {};
      const variant: "original" | "web" =
        body.variant === "web" ? "web" : "original";

      // Tag-Filter: wenn gegeben, Files via UND-Filter resolven. Wir
      // nehmen NUR ready-Files und ueberspringen rejected/hidden — der
      // Studio-Download soll nicht versehentlich abgelehnte Uploads
      // einpacken.
      let fileIds: string[] | null = null;
      let label = "studio_all";
      if (body.tagIds && body.tagIds.length > 0) {
        const files = await prisma.file.findMany({
          where: {
            ...galleryFilesWhere(gallery.id),
            status: "ready",
            publicVisibility: "visible",
            AND: body.tagIds.map((tagId) => ({
              tags: { some: { tagId } },
            })),
          },
          select: { id: true },
        });
        if (files.length === 0) {
          return reply.status(400).send({
            error: "no_files_matching_filter",
            message: "Keine Dateien passen zum Tag-Filter.",
          });
        }
        fileIds = files.map((f) => f.id);
        // Label trackt im Audit was gewaehlt war — anonyme Tag-Liste
        // reicht, Tag-Namen sind nicht persistent (User kann sie spaeter
        // umbenennen, wir wollen historisches Label).
        label = `studio_tags_${body.tagIds.slice().sort().join("_")}`;
      }

      const zipDownload = await requestZipDownload({
        tenantId: gallery.tenantId,
        galleryId: gallery.id,
        accessId: null,
        source: "studio",
        fileIds,
        label,
        variant,
      });
      return reply.status(202).send({
        id: zipDownload.id,
        status: zipDownload.status,
        fileCount: fileIds?.length ?? null,
      });
    }
  );

  app.get<{ Params: { id: string; zipId: string } }>(
    "/galleries/:id/download/zip/:zipId",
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

      const zip = await prisma.zipDownload.findFirst({
        where: { id: req.params.zipId, galleryId: gallery.id },
        include: {
          parts: {
            select: {
              partIndex: true,
              label: true,
              storageKey: true,
              sizeBytes: true,
              fileCount: true,
            },
            orderBy: { partIndex: "asc" },
          },
        },
      });
      if (!zip) return reply.status(404).send({ error: "not_found" });

      const query = req.query as
        | { download?: string; part?: string }
        | undefined;
      const wantsDownload = query?.download === "1";
      const isMulti = zip.partCount >= 2;

      if (zip.status === "ready" && wantsDownload) {
        if (isMulti) {
          const partNum = Number(query?.part);
          const part = zip.parts.find((p) => p.partIndex === partNum);
          if (!part) {
            return reply.status(400).send({
              error: "part_required",
              parts: zip.parts.map((p) => ({
                index: p.partIndex,
                label: p.label,
                sizeBytes: p.sizeBytes ? Number(p.sizeBytes) : null,
                fileCount: p.fileCount,
              })),
            });
          }
          const url = await presignGet({
            key: part.storageKey,
            responseContentDisposition: contentDisposition("attachment", zipPartFilename(
              zip.id,
              part.partIndex,
              part.label
            )),
            ttlSeconds: ZIP_DOWNLOAD_TTL_SECONDS,
          });
          return reply.redirect(url);
        }
        if (zip.storageKey) {
          const url = await presignGet({
            key: zip.storageKey,
            responseContentDisposition: contentDisposition("attachment", `lumio-${zip.id.slice(
              0,
              8
            )}.zip`),
            ttlSeconds: ZIP_DOWNLOAD_TTL_SECONDS,
          });
          return reply.redirect(url);
        }
      }
      return {
        id: zip.id,
        ...publicZipStatus(zip),
        fileCount: zip.fileCount,
        sizeBytes: zip.sizeBytes ? Number(zip.sizeBytes) : null,
        expiresAt: zip.expiresAt,
        partCount: zip.partCount,
        parts: isMulti
          ? zip.parts.map((p) => ({
              index: p.partIndex,
              label: p.label,
              sizeBytes: p.sizeBytes ? Number(p.sizeBytes) : null,
              fileCount: p.fileCount,
            }))
          : undefined,
      };
    }
  );

  // -------------------------------------------------------------------------
  // GET /galleries/:id/download/zip/:zipId/share-url
  // -------------------------------------------------------------------------
  // Direkt-teilbare S3-presigned URL fuer das ZIP. Use-Case: Studio baut
  // eine Tag-gefilterte ZIP und schickt der Kundin den Link per Mail —
  // ohne dass die Kundin einen Lumio-Login braucht.
  //
  // Gueltigkeit: 24h. Sollte einer der angemessenen Default sein —
  // Kundin oeffnet die Mail nicht immer sofort, aber 7 Tage waeren
  // schon Security-Risiko falls die Mail durchsickert.
  app.get<{ Params: { id: string; zipId: string } }>(
    "/galleries/:id/download/zip/:zipId/share-url",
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

      const zip = await prisma.zipDownload.findFirst({
        where: { id: req.params.zipId, galleryId: gallery.id },
        include: {
          parts: {
            select: {
              partIndex: true,
              label: true,
              storageKey: true,
              sizeBytes: true,
              fileCount: true,
            },
            orderBy: { partIndex: "asc" },
          },
        },
      });
      if (!zip) return reply.status(404).send({ error: "not_found" });
      const isMulti = zip.partCount >= 2;
      if (zip.status !== "ready" || (!zip.storageKey && !isMulti)) {
        return reply
          .status(409)
          .send({ error: "not_ready", status: zip.status });
      }

      const SHARE_TTL_SECONDS = 24 * 60 * 60;
      const expiresAt = new Date(
        Date.now() + SHARE_TTL_SECONDS * 1000
      ).toISOString();

      if (isMulti) {
        // Mehrteilig: pro Teil eine eigene signierte URL.
        const parts = await Promise.all(
          zip.parts.map(async (p) => ({
            index: p.partIndex,
            label: p.label,
            sizeBytes: p.sizeBytes ? Number(p.sizeBytes) : null,
            fileCount: p.fileCount,
            url: await presignGet({
              key: p.storageKey,
              responseContentDisposition: contentDisposition("attachment", zipPartFilename(
                zip.id,
                p.partIndex,
                p.label
              )),
              ttlSeconds: SHARE_TTL_SECONDS,
            }),
          }))
        );
        return {
          expiresAt,
          fileCount: zip.fileCount,
          sizeBytes: zip.sizeBytes ? Number(zip.sizeBytes) : null,
          partCount: zip.partCount,
          parts,
        };
      }

      const url = await presignGet({
        key: zip.storageKey!,
        responseContentDisposition: contentDisposition("attachment", `lumio-${zip.id.slice(
          0,
          8
        )}.zip`),
        ttlSeconds: SHARE_TTL_SECONDS,
      });
      return {
        url,
        expiresAt,
        fileCount: zip.fileCount,
        sizeBytes: zip.sizeBytes ? Number(zip.sizeBytes) : null,
      };
    }
  );
}
