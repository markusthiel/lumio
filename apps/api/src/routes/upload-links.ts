/**
 * Lumio API — Upload-Links
 *
 * Öffentliche Drag-and-Drop-Endpunkte pro Galerie. Studio-User legt
 * einen Link mit Token an, teilt die URL (z.B. an einen Trauzeugen),
 * Empfänger lädt Bilder hoch ohne sich einzuloggen.
 *
 * Studio-Routes (auth = Owner):
 *   GET    /galleries/:id/upload-links
 *   POST   /galleries/:id/upload-links
 *   PATCH  /galleries/:id/upload-links/:linkId
 *   DELETE /galleries/:id/upload-links/:linkId
 *
 * All of it sits behind the upload_links feature flag (#84, on by default).
 * Switched off: public routes answer 404 like an unknown token, the studio
 * routes refuse to list, create or change links. Deleting a link and
 * approving or rejecting uploads that already came in keep working.
 *
 * Public-Routes (Token-basiert, kein Login):
 *   GET    /u/:token              → Meta für die Upload-Page
 *   POST   /u/:token/unlock       → Passwort prüfen, Session-Cookie setzen
 *   POST   /u/:token/uploads/init → Presigned URLs holen
 *   POST   /u/:token/uploads/complete → Upload abschließen
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { randomBytes, randomUUID } from "crypto";

import { prisma } from "../db.js";
import { sanitizeOriginalFilename } from "../lib/filename.js";
import { config } from "../config.js";
import { hashPassword, verifyPassword } from "../services/auth.js";
import { detectFileKind } from "../services/filekind.js";
import { uploadContentType } from "../services/served-content-type.js";
import { effectiveAllowedKinds, isKindAllowed } from "../services/upload-allow.js";
import { isStudioArchived } from "../services/studio-archive.js";
import { isTenantPubliclyVisible } from "../services/tenant.js";
import {
  effectiveUploadLimitBytes,
  formatLimit,
} from "../services/upload-limit.js";
import {
  deleteFileObjects,
  fileHasPrintOrders,
  findOrderedFiles,
  type StoredFile,
} from "../services/file-deletion.js";
import { galleriesShowingFiles, invalidateZipCacheForGallery } from "../services/zip-cache.js";
import {
  originalKey,
  uploadKey,
  presignPut,
  createMultipartUpload,
  presignUploadPart,
  numberOfParts,
  chunkSizeBytes,
  MULTIPART_THRESHOLD,
} from "../services/storage.js";
import { createUploadLinkToken, isUploadLinkTokenValid } from "../services/visitor.js";
import { notifyUploadReceived } from "../services/notifier.js";
import { publish } from "../services/events.js";
import { startLinkUploads } from "../services/upload-link-limits.js";
import { checkStorageLimit } from "../services/usage.js";
import { logEvent } from "../services/audit.js";
import { checkUploadedSize, rejectUpload } from "../services/upload-verify.js";
import {
  assembleUpload,
  startProcessing,
  takeOverDirectUpload,
} from "../services/upload-finalize.js";
import { galleryAccessWhere } from "../lib/gallery-access.js";
import { nextFileSortIndex } from "../services/file-order.js";
import { isFeatureEnabled } from "../services/feature-flags.js";

/** Thrown inside the completion transaction to roll back the file claim
 *  when the upload link has no room left for the file. */
class LinkHasNoRoom extends Error {}

const MAX_FILES_PER_INIT = 100; // bewusst niedriger als bei /uploads/init
                                 // weil die UX einer Drag-Drop-Page anders ist

// --------- Studio-Routes ---------

const createSchema = z.object({
  label: z.string().min(1).max(120),
  password: z.string().min(4).max(200).optional(),
  maxFiles: z.number().int().positive().max(10000).nullable().optional(),
  maxBytesTotal: z
    .number()
    .int()
    .positive()
    .max(100 * 1024 * 1024 * 1024) // 100 GB Cap pro Link
    .nullable()
    .optional(),
  // Per-File-Limit für DIESEN Link in Bytes. Null/undefined = Tenant-
  // Limit erben. Wenn gesetzt: wird in der Route gegen Tenant-Limit
  // gegengeprüft (Link darf nicht über Tenant), nicht hier im Schema —
  // Schema kennt den Tenant nicht.
  maxFileBytes: z
    .number()
    .int()
    .positive()
    .max(100 * 1024 * 1024 * 1024)
    .nullable()
    .optional(),
  expiresAt: z.string().datetime().nullable().optional(),
});

const patchSchema = z.object({
  label: z.string().min(1).max(120).optional(),
  active: z.boolean().optional(),
  password: z.string().min(4).max(200).nullable().optional(),
  // null = Limit entfernen, undefined = nicht ändern
  maxFiles: z.number().int().positive().max(10000).nullable().optional(),
  maxBytesTotal: z
    .number()
    .int()
    .positive()
    .max(100 * 1024 * 1024 * 1024)
    .nullable()
    .optional(),
  maxFileBytes: z
    .number()
    .int()
    .positive()
    .max(100 * 1024 * 1024 * 1024)
    .nullable()
    .optional(),
  expiresAt: z.string().datetime().nullable().optional(),
});

// --------- Public-Routes ---------

const unlockSchema = z.object({
  password: z.string().min(1).max(200),
});

const uploadInitSchema = z.object({
  files: z
    .array(
      z.object({
        // Stored, used for the storage key and later as ZIP entry and
        // download name: cleaned here, see lib/filename.ts.
        filename: z.string().min(1).max(500).transform(sanitizeOriginalFilename),
        sizeBytes: z.number().int().positive(),
        mimeType: z.string().min(1).max(200),
      })
    )
    .min(1)
    .max(MAX_FILES_PER_INIT),
});

const uploadCompleteSchema = z.object({
  fileId: z.string().uuid(),
  parts: z
    .array(
      z.object({
        partNumber: z.number().int().positive(),
        eTag: z.string().min(1),
      })
    )
    .optional(),
});

// --------- Helpers ---------

/** Erzeugt einen URL-safen Token, ca. 43 Chars. */
function generateToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Cookie-Name für die Upload-Session (nach erfolgreichem Passwort). */
function uploadCookieName(linkId: string): string {
  return `lumio_upload_${linkId.replace(/-/g, "")}`;
}

/** Lädt einen UploadLink anhand des Tokens und prüft Aktivität +
 * Expiry. Returnt null wenn unauthentic oder abgelaufen. */
async function loadLink(token: string) {
  const link = await prisma.uploadLink.findUnique({
    where: { token },
    include: {
      gallery: {
        select: {
          id: true,
          tenantId: true,
          status: true,
          // tenant.maxUploadMib brauchen wir im Init-Endpoint zur
          // effektiven Limit-Berechnung
          tenant: {
            select: {
              maxUploadMib: true,
              uploadAllowedKinds: true,
              status: true,
            },
          },
        },
      },
    },
  });
  if (!link) return null;
  if (!link.active) return null;
  // Studio nicht mehr oeffentlich (suspended / archived / Loeschantrag)
  // → Gast-Uploads sind dicht. Sonst koennten waehrend der Loesch-
  // Karenzphase noch neue Daten in ein Studio laufen, das gerade
  // abgebaut wird.
  if (!isTenantPubliclyVisible(link.gallery.tenant.status)) return null;
  if (await isStudioArchived(link.gallery.tenantId)) return null;
  if (link.gallery.status === "archived") return null;
  if (link.expiresAt && link.expiresAt < new Date()) return null;
  // Feature switched off for the studio: same answer as an unknown link,
  // so it is not visible whether one existed.
  if (!(await isFeatureEnabled(link.gallery.tenantId, "upload_links"))) return null;
  return link;
}

/** Prüft ob die Upload-Page für diesen Link unlocked ist (Passwort
 * bereits eingegeben). Bei links ohne passwordHash automatisch true. */
function isUnlocked(
  req: FastifyRequest,
  link: { id: string; passwordHash: string | null }
): boolean {
  if (!link.passwordHash) return true;
  const cookie = req.cookies?.[uploadCookieName(link.id)];
  return isUploadLinkTokenValid(cookie ?? "", {
    id: link.id,
    passwordHash: link.passwordHash,
  });
}

function linkLimitMessage(
  error: "link_file_limit_reached" | "link_size_limit_reached",
  maxFiles: number | null
): string {
  return error === "link_file_limit_reached"
    ? `Dieser Link erlaubt nur ${maxFiles} Dateien insgesamt.`
    : `Dieser Link hat sein Gesamt-Größen-Limit erreicht.`;
}

async function findOwnedGallery(req: FastifyRequest, galleryId: string) {
  const s = req.requireAuth();
  return prisma.gallery.findFirst({
    where: { id: galleryId, tenantId: req.tenantId, ...galleryAccessWhere(s) },
    select: { id: true, tenantId: true, kind: true },
  });
}

/** Like findOwnedGallery, for the routes that list, create or change upload
 *  links: null as well while the upload_links feature is off (#84). */
async function findGalleryForLinks(req: FastifyRequest, galleryId: string) {
  if (!(await isFeatureEnabled(req.tenantId, "upload_links"))) return null;
  const gallery = await findOwnedGallery(req, galleryId);
  // Sammelgalerien (#104) nehmen keine Uploads an.
  return gallery && gallery.kind !== "collection" ? gallery : null;
}

// =============================================================================

export async function registerUploadLinkRoutes(app: FastifyInstance) {
  // -------------------------------------------------------------------------
  // GET /galleries/:id/upload-links — Liste der Links für die Galerie
  // -------------------------------------------------------------------------
  app.get<{ Params: { id: string } }>(
    "/galleries/:id/upload-links",
    async (req, reply) => {
      const gallery = await findGalleryForLinks(req, req.params.id);
      if (!gallery) return reply.status(404).send({ error: "not_found" });

      const links = await prisma.uploadLink.findMany({
        where: { galleryId: gallery.id },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          token: true,
          label: true,
          active: true,
          maxFiles: true,
          maxBytesTotal: true,
          maxFileBytes: true,
          expiresAt: true,
          uploadCount: true,
          bytesUploaded: true,
          lastUploadAt: true,
          createdAt: true,
          // passwordHash nur kurz für die hasPassword-Ableitung — wird
          // nicht ans Frontend gegeben
          passwordHash: true,
        },
      });

      return links.map((l) => ({
        ...l,
        passwordHash: undefined,
        hasPassword: l.passwordHash !== null,
        maxBytesTotal: l.maxBytesTotal?.toString() ?? null,
        maxFileBytes: l.maxFileBytes?.toString() ?? null,
        bytesUploaded: l.bytesUploaded.toString(),
      }));
    }
  );

  app.get<{ Params: { id: string; linkId: string } }>(
    "/galleries/:id/upload-links/:linkId",
    async (req, reply) => {
      const gallery = await findGalleryForLinks(req, req.params.id);
      if (!gallery) return reply.status(404).send({ error: "not_found" });

      const link = await prisma.uploadLink.findFirst({
        where: { id: req.params.linkId, galleryId: gallery.id },
        select: {
          id: true,
          token: true,
          label: true,
          active: true,
          maxFiles: true,
          maxBytesTotal: true,
          maxFileBytes: true,
          expiresAt: true,
          uploadCount: true,
          bytesUploaded: true,
          lastUploadAt: true,
          createdAt: true,
          passwordHash: true,
        },
      });
      if (!link) return reply.status(404).send({ error: "not_found" });

      return {
        ...link,
        passwordHash: undefined,
        hasPassword: link.passwordHash !== null,
        maxBytesTotal: link.maxBytesTotal?.toString() ?? null,
        maxFileBytes: link.maxFileBytes?.toString() ?? null,
        bytesUploaded: link.bytesUploaded.toString(),
      };
    }
  );

  // -------------------------------------------------------------------------
  // POST /galleries/:id/upload-links — Neuen Link anlegen
  // -------------------------------------------------------------------------
  app.post<{ Params: { id: string } }>(
    "/galleries/:id/upload-links",
    async (req, reply) => {
      const gallery = await findGalleryForLinks(req, req.params.id);
      if (!gallery) return reply.status(404).send({ error: "not_found" });

      const body = createSchema.parse(req.body);

      // Link-Per-File-Limit darf nicht über Tenant-Limit. Wir holen
      // das Tenant-Limit und werten effektiv aus — Link soll runter
      // dürfen, nie rauf.
      if (body.maxFileBytes !== undefined && body.maxFileBytes !== null) {
        const tenant = await prisma.tenant.findUnique({
          where: { id: req.tenantId },
          select: { maxUploadMib: true },
        });
        const tenantLimit = effectiveUploadLimitBytes({
          tenantMaxUploadMib: tenant?.maxUploadMib ?? null,
        });
        if (BigInt(body.maxFileBytes) > tenantLimit) {
          return reply.status(400).send({
            error: "link_limit_exceeds_tenant",
            message: `Link limit ${formatLimit(BigInt(body.maxFileBytes))} exceeds tenant limit ${formatLimit(tenantLimit)}`,
            tenantLimitBytes: tenantLimit.toString(),
          });
        }
      }

      const passwordHash = body.password
        ? await hashPassword(body.password)
        : null;

      const link = await prisma.uploadLink.create({
        data: {
          galleryId: gallery.id,
          token: generateToken(),
          label: body.label,
          passwordHash,
          maxFiles: body.maxFiles ?? null,
          maxBytesTotal:
            body.maxBytesTotal !== undefined && body.maxBytesTotal !== null
              ? BigInt(body.maxBytesTotal)
              : null,
          maxFileBytes:
            body.maxFileBytes !== undefined && body.maxFileBytes !== null
              ? BigInt(body.maxFileBytes)
              : null,
          expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
        },
      });

      await logEvent({
        tenantId: req.tenantId,
        actorType: "user",
        actorId: req.session?.user.id,
        action: "upload_link.create",
        targetType: "upload_link",
        payload: { galleryId: gallery.id, ...{ uploadLinkId: link.id, label: link.label } },
        ipAddress: req.ip,
      });

      return reply.status(201).send({
        id: link.id,
        token: link.token,
        label: link.label,
        active: link.active,
        hasPassword: link.passwordHash !== null,
        maxFiles: link.maxFiles,
        maxBytesTotal: link.maxBytesTotal?.toString() ?? null,
        maxFileBytes: link.maxFileBytes?.toString() ?? null,
        expiresAt: link.expiresAt,
        uploadCount: link.uploadCount,
        bytesUploaded: link.bytesUploaded.toString(),
        lastUploadAt: link.lastUploadAt,
        createdAt: link.createdAt,
      });
    }
  );

  // -------------------------------------------------------------------------
  // PATCH /galleries/:id/upload-links/:linkId
  // -------------------------------------------------------------------------
  app.patch<{ Params: { id: string; linkId: string } }>(
    "/galleries/:id/upload-links/:linkId",
    async (req, reply) => {
      const gallery = await findGalleryForLinks(req, req.params.id);
      if (!gallery) return reply.status(404).send({ error: "not_found" });

      const body = patchSchema.parse(req.body);

      // Vorher Existenz prüfen + Ownership via galleryId-Filter
      const existing = await prisma.uploadLink.findFirst({
        where: { id: req.params.linkId, galleryId: gallery.id },
        select: { id: true },
      });
      if (!existing) return reply.status(404).send({ error: "not_found" });

      // Update-Data zusammenbauen. undefined → Feld nicht ändern,
      // null → Feld auf null setzen (Passwort entfernen etc.)
      const data: Record<string, unknown> = {};
      if (body.label !== undefined) data.label = body.label;
      if (body.active !== undefined) data.active = body.active;
      if (body.password !== undefined) {
        data.passwordHash = body.password
          ? await hashPassword(body.password)
          : null;
      }
      if (body.maxFiles !== undefined) data.maxFiles = body.maxFiles;
      if (body.maxBytesTotal !== undefined) {
        data.maxBytesTotal =
          body.maxBytesTotal !== null ? BigInt(body.maxBytesTotal) : null;
      }
      if (body.maxFileBytes !== undefined) {
        if (body.maxFileBytes !== null) {
          // Gegen Tenant-Limit prüfen — Link darf nur runter
          const tenant = await prisma.tenant.findUnique({
            where: { id: req.tenantId },
            select: { maxUploadMib: true },
          });
          const tenantLimit = effectiveUploadLimitBytes({
            tenantMaxUploadMib: tenant?.maxUploadMib ?? null,
          });
          if (BigInt(body.maxFileBytes) > tenantLimit) {
            return reply.status(400).send({
              error: "link_limit_exceeds_tenant",
              message: `Link limit ${formatLimit(BigInt(body.maxFileBytes))} exceeds tenant limit ${formatLimit(tenantLimit)}`,
              tenantLimitBytes: tenantLimit.toString(),
            });
          }
          data.maxFileBytes = BigInt(body.maxFileBytes);
        } else {
          data.maxFileBytes = null;
        }
      }
      if (body.expiresAt !== undefined) {
        data.expiresAt = body.expiresAt ? new Date(body.expiresAt) : null;
      }

      const updated = await prisma.uploadLink.update({
        where: { id: existing.id },
        data,
      });

      await logEvent({
        tenantId: req.tenantId,
        actorType: "user",
        actorId: req.session?.user.id,
        action: "upload_link.update",
        targetType: "upload_link",
        payload: { galleryId: gallery.id, ...{
          uploadLinkId: updated.id,
          changed: Object.keys(data),
        } },
        ipAddress: req.ip,
      });

      return {
        id: updated.id,
        label: updated.label,
        active: updated.active,
        hasPassword: updated.passwordHash !== null,
        maxFiles: updated.maxFiles,
        maxBytesTotal: updated.maxBytesTotal?.toString() ?? null,
        maxFileBytes: updated.maxFileBytes?.toString() ?? null,
        expiresAt: updated.expiresAt,
      };
    }
  );

  // -------------------------------------------------------------------------
  // DELETE /galleries/:id/upload-links/:linkId
  // -------------------------------------------------------------------------
  app.delete<{ Params: { id: string; linkId: string } }>(
    "/galleries/:id/upload-links/:linkId",
    async (req, reply) => {
      const gallery = await findOwnedGallery(req, req.params.id);
      if (!gallery) return reply.status(404).send({ error: "not_found" });

      const existing = await prisma.uploadLink.findFirst({
        where: { id: req.params.linkId, galleryId: gallery.id },
        select: { id: true, label: true },
      });
      if (!existing) return reply.status(404).send({ error: "not_found" });

      await prisma.uploadLink.delete({ where: { id: existing.id } });

      // Files behalten (uploadLinkId wird per SetNull in der DB
      // genullt — sie bleiben in der Galerie sichtbar bzw. weiterhin
      // 'hidden' wenn sie nie freigegeben wurden).

      await logEvent({
        tenantId: req.tenantId,
        actorType: "user",
        actorId: req.session?.user.id,
        action: "upload_link.delete",
        targetType: "upload_link",
        payload: { galleryId: gallery.id, ...{ uploadLinkId: existing.id, label: existing.label } },
        ipAddress: req.ip,
      });

      return reply.status(204).send();
    }
  );

  // -------------------------------------------------------------------------
  // POST /galleries/:id/files/:fileId/approve
  //   Studio-User gibt einen via upload_link reingekommenen File frei
  //   → publicVisibility 'hidden' → 'visible'.
  // -------------------------------------------------------------------------
  app.post<{ Params: { id: string; fileId: string }; Body: unknown }>(
    "/galleries/:id/files/:fileId/approve",
    async (req, reply) => {
      const gallery = await findOwnedGallery(req, req.params.id);
      if (!gallery) return reply.status(404).send({ error: "not_found" });

      const file = await prisma.file.findFirst({
        where: { id: req.params.fileId, galleryId: gallery.id },
        select: { id: true, publicVisibility: true },
      });
      if (!file) return reply.status(404).send({ error: "not_found" });

      if (file.publicVisibility === "visible") {
        return { fileId: file.id, publicVisibility: "visible" };
      }

      // Only a pending upload. The original of a rejected one is gone, so
      // it must not come back as a visible (and orderable) photo.
      const approved = await prisma.file.updateMany({
        where: { id: file.id, publicVisibility: "hidden" },
        data: { publicVisibility: "visible" },
      });
      if (approved.count === 0) {
        return reply.status(409).send(FILE_NOT_PENDING);
      }

      await logEvent({
        tenantId: req.tenantId,
        actorType: "user",
        actorId: req.session?.user.id,
        action: "file.approve",
        targetType: "upload_link",
        payload: { galleryId: gallery.id, ...{ fileId: file.id } },
        ipAddress: req.ip,
      });

      // Realtime: Customer-Galerien können das File sehen sobald sie
      // refreshen. Studio-Browser-Tabs kriegen einen Push.
      publish(gallery.id, {
        type: "file.visibility",
        fileId: file.id,
        publicVisibility: "visible",
      });

      // ZIP-Cache invalidieren — File ist jetzt im Customer-View und
      // damit in künftigen ZIPs enthalten.
      const zipGalleries = await galleriesShowingFiles(gallery.id, [file.id]);
      await invalidateZipCacheForGallery(zipGalleries, {
        log: app.log,
        reason: "file_approved",
      });

      return { fileId: file.id, publicVisibility: "visible" };
    }
  );

  // -------------------------------------------------------------------------
  // POST /galleries/:id/uploads/approve-bulk
  //   Mehrere Files in einem Call freigeben. Erwartet { fileIds: [] }.
  //   Returnt nur die IDs die wirklich freigegeben wurden — IDs die
  //   schon visible waren oder nicht zur Galerie gehören werden
  //   stillschweigend übersprungen (Idempotenz).
  // -------------------------------------------------------------------------
  app.post<{ Params: { id: string }; Body: unknown }>(
    "/galleries/:id/uploads/approve-bulk",
    async (req, reply) => {
      const gallery = await findOwnedGallery(req, req.params.id);
      if (!gallery) return reply.status(404).send({ error: "not_found" });

      const bodySchema = z.object({
        fileIds: z.array(z.string().uuid()).min(1).max(500),
      });
      const body = bodySchema.safeParse(req.body);
      if (!body.success) {
        return reply.status(400).send({ error: "invalid_body" });
      }

      // Erst raussuchen welche Files überhaupt approve-relevant sind:
      // - gehören zur Galerie (Anti-Tampering)
      // - sind heute pending (publicVisibility=hidden)
      // visible-Files filtern wir raus damit wir keinen unnötigen
      // UPDATE machen und keinen Approve-Audit-Eintrag schreiben für
      // einen No-Op.
      const relevant = await prisma.file.findMany({
        where: {
          id: { in: body.data.fileIds },
          galleryId: gallery.id,
          publicVisibility: "hidden",
        },
        select: { id: true },
      });
      if (relevant.length === 0) {
        return { approved: [] };
      }
      let ids = relevant.map((f) => f.id);

      const approved = await prisma.file.updateMany({
        where: { id: { in: ids }, publicVisibility: "hidden" },
        data: { publicVisibility: "visible" },
      });
      if (approved.count < ids.length) {
        // Some were rejected (or deleted) since the read above.
        const visible = await prisma.file.findMany({
          where: { id: { in: ids }, publicVisibility: "visible" },
          select: { id: true },
        });
        ids = visible.map((f) => f.id);
        if (ids.length === 0) return { approved: [] };
      }

      // Ein Audit-Event pro File. Bei großen Bulks (z.B. 200 Files)
      // könnte man ein einzelnes Aggregat-Event loggen, aber dann
      // verliert man die Auswertbarkeit pro File. Für die
      // Sichtbarkeits-History ist pro-File besser.
      for (const fileId of ids) {
        await logEvent({
          tenantId: req.tenantId,
          actorType: "user",
          actorId: req.session?.user.id,
          action: "file.approve",
          targetType: "upload_link",
          payload: { galleryId: gallery.id, fileId, bulk: true },
          ipAddress: req.ip,
        });
        publish(gallery.id, {
          type: "file.visibility",
          fileId,
          publicVisibility: "visible",
        });
      }

      // Cache einmal invalidieren statt N-mal — alle ids gehören
      // zur selben Galerie, also reicht ein Aufruf am Ende.
      const zipGalleries = await galleriesShowingFiles(gallery.id, ids);
      await invalidateZipCacheForGallery(zipGalleries, {
        log: app.log,
        reason: `bulk_approve_${ids.length}`,
      });

      return { approved: ids };
    }
  );

  // -------------------------------------------------------------------------
  // POST /galleries/:id/files/:fileId/reject
  //   Studio-User lehnt einen via upload_link reingekommenen File ab.
  //   S3-Objekte (Original + Renditions) werden physisch gelöscht,
  //   DB-Row bleibt mit publicVisibility="rejected" + Audit-Daten.
  //   409 file_not_pending for a photo that no longer waits for approval,
  //   409 file_has_print_orders for one that is part of a print order.
  // -------------------------------------------------------------------------
  app.post<{ Params: { id: string; fileId: string }; Body: unknown }>(
    "/galleries/:id/files/:fileId/reject",
    async (req, reply) => {
      const gallery = await findOwnedGallery(req, req.params.id);
      if (!gallery) return reply.status(404).send({ error: "not_found" });

      const bodySchema = z.object({
        reason: z.string().max(500).optional().nullable(),
      });
      const body = bodySchema.safeParse(req.body);
      if (!body.success) {
        return reply.status(400).send({ error: "invalid_body" });
      }

      const file = await prisma.file.findFirst({
        where: { id: req.params.fileId, galleryId: gallery.id },
        select: {
          id: true,
          galleryId: true,
          publicVisibility: true,
          storageKey: true,
          renditions: { select: { storageKey: true } },
        },
      });
      if (!file) return reply.status(404).send({ error: "not_found" });

      // Idempotenz: schon rejected → einfach zurückgeben
      if (file.publicVisibility === "rejected") {
        return { fileId: file.id, publicVisibility: "rejected" };
      }

      const ordered = await findOrderedFiles([file.id]);
      if (ordered.length > 0) {
        return reply.status(409).send(fileHasPrintOrders(ordered));
      }

      const rejected = await rejectFile({
        file,
        reason: body.data.reason ?? null,
        actorUserId: req.session?.user.id ?? null,
        tenantId: req.tenantId,
        ipAddress: req.ip,
      });
      if (!rejected) return reply.status(409).send(FILE_NOT_PENDING);

      // ZIP-Cache invalidieren — File ist jetzt rejected, S3-Objekte
      // sind weg, alte ZIPs die das File enthielten oder einen
      // dangling storageKey hätten sind ungültig.
      const zipGalleries = await galleriesShowingFiles(gallery.id, [file.id]);
      await invalidateZipCacheForGallery(zipGalleries, {
        log: app.log,
        reason: "file_rejected",
      });

      return { fileId: file.id, publicVisibility: "rejected" };
    }
  );

  // -------------------------------------------------------------------------
  // POST /galleries/:id/uploads/reject-bulk
  //   Mehrere Files in einem Call ablehnen mit GEMEINSAMEM Grund.
  //   Returnt nur die IDs die tatsächlich abgelehnt wurden.
  // -------------------------------------------------------------------------
  app.post<{ Params: { id: string }; Body: unknown }>(
    "/galleries/:id/uploads/reject-bulk",
    async (req, reply) => {
      const gallery = await findOwnedGallery(req, req.params.id);
      if (!gallery) return reply.status(404).send({ error: "not_found" });

      const bodySchema = z.object({
        fileIds: z.array(z.string().uuid()).min(1).max(500),
        reason: z.string().max(500).optional().nullable(),
      });
      const body = bodySchema.safeParse(req.body);
      if (!body.success) {
        return reply.status(400).send({ error: "invalid_body" });
      }

      // Only files of this gallery that wait for approval (anti-tampering,
      // idempotent on a double click). Rejecting deletes the original, so a
      // visible photo is left alone.
      const relevant = await prisma.file.findMany({
        where: {
          id: { in: body.data.fileIds },
          galleryId: gallery.id,
          publicVisibility: "hidden",
        },
        select: {
          id: true,
          galleryId: true,
          storageKey: true,
          renditions: { select: { storageKey: true } },
        },
      });
      if (relevant.length === 0) {
        return { rejected: [] };
      }

      // All or nothing, like the bulk delete.
      const ordered = await findOrderedFiles(relevant.map((f) => f.id));
      if (ordered.length > 0) {
        return reply.status(409).send(fileHasPrintOrders(ordered));
      }

      // Sequenziell durchgehen — bei 200 Files sind das 200 S3-Deletes,
      // parallel wäre theoretisch schneller aber wir haben dann
      // Connection-Pool-Druck und Audit-Reihenfolge wäre nicht-deterministisch.
      // Bei Bulk-Rejects in dieser Größenordnung (~30 Min Junggesellenabend-
      // Fotos) sequenziell mit ~50ms pro S3-Delete = ~10s; akzeptabel.
      const rejectedIds: string[] = [];
      for (const f of relevant) {
        const rejected = await rejectFile({
          file: f,
          reason: body.data.reason ?? null,
          actorUserId: req.session?.user.id ?? null,
          tenantId: req.tenantId,
          ipAddress: req.ip,
          bulk: true,
        });
        if (rejected) rejectedIds.push(f.id);
      }

      if (rejectedIds.length > 0) {
        const zipGalleries = await galleriesShowingFiles(gallery.id, rejectedIds);
        await invalidateZipCacheForGallery(zipGalleries, {
          log: app.log,
          reason: `bulk_reject_${rejectedIds.length}`,
        });
      }

      return { rejected: rejectedIds };
    }
  );

  // =========================================================================
  // Public-Routes (Token-basiert, kein Login)
  // =========================================================================

  // -------------------------------------------------------------------------
  // GET /u/:token — Meta für die Upload-Page
  // -------------------------------------------------------------------------
  app.get<{ Params: { token: string } }>(
    "/u/:token",
    async (req, reply) => {
      const link = await loadLink(req.params.token);
      if (!link) {
        return reply.status(404).send({ error: "not_found_or_expired" });
      }

      const gallery = await prisma.gallery.findUnique({
        where: { id: link.galleryId },
        select: { title: true, slug: true },
      });

      // Effektives Pro-File-Limit damit Drop-Zone schon vor dem
      // Upload zeigen kann was geht.
      const effectivePerFile = effectiveUploadLimitBytes({
        tenantMaxUploadMib: link.gallery.tenant.maxUploadMib,
        linkMaxFileBytes: link.maxFileBytes,
      });

      return {
        label: link.label,
        galleryTitle: gallery?.title ?? "",
        hasPassword: link.passwordHash !== null,
        unlocked: isUnlocked(req, link),
        // Limits-Info damit das Frontend Hinweise zeigen kann
        // ("noch X Files möglich")
        limits: {
          maxFiles: link.maxFiles,
          maxBytesTotal: link.maxBytesTotal?.toString() ?? null,
          maxFileBytes: link.maxFileBytes?.toString() ?? null,
          /** Effektives Pro-File-Limit (Tenant-Setting + Link-Override
           *  + Hard-Cap zusammen aufgelöst). Frontend nutzt das für
           *  den "max X GB pro Datei"-Hinweis in der Drop-Zone. */
          effectivePerFileBytes: effectivePerFile.toString(),
          usedFiles: link.uploadCount,
          usedBytes: link.bytesUploaded.toString(),
        },
      };
    }
  );

  // -------------------------------------------------------------------------
  // POST /u/:token/unlock — Passwort prüfen
  // -------------------------------------------------------------------------
  app.post<{ Params: { token: string }; Body: unknown }>(
    "/u/:token/unlock",
    // Same limit as for galleries (/g/:slug/unlock).
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const link = await loadLink(req.params.token);
      if (!link) {
        return reply.status(404).send({ error: "not_found_or_expired" });
      }
      if (!link.passwordHash) {
        // Kein Passwort gesetzt — Unlock ist Identitätsfunktion.
        return { ok: true };
      }

      const body = unlockSchema.parse(req.body);
      const match = await verifyPassword(link.passwordHash, body.password);
      await logEvent({
        tenantId: link.gallery.tenantId,
        actorType: "access",
        actorId: null,
        action: match ? "upload_link.unlock" : "upload_link.unlock.failed",
        targetType: "upload_link",
        targetId: link.id,
        payload: { galleryId: link.gallery.id },
        // Only to recognise somebody guessing the password.
        ipAddress: match ? null : req.ip,
      });
      if (!match) {
        return reply.status(401).send({ error: "wrong_password" });
      }

      // Session-Cookie setzen, signiert und an Link, Ablauf und Passwort
      // gebunden (services/visitor.ts). An den Pfad gebunden, damit er
      // nicht bei anderen Endpoints auftaucht.
      const { token, maxAgeSeconds } = createUploadLinkToken({
        id: link.id,
        passwordHash: link.passwordHash,
        expiresAt: link.expiresAt,
      });
      reply.setCookie(uploadCookieName(link.id), token, {
        path: `/api/v1/u/${req.params.token}`,
        httpOnly: true,
        sameSite: "lax",
        secure: config.NODE_ENV === "production",
        maxAge: maxAgeSeconds,
      });

      return { ok: true };
    }
  );

  // -------------------------------------------------------------------------
  // POST /u/:token/uploads/init — Presigned URLs für Files holen
  // -------------------------------------------------------------------------
  app.post<{ Params: { token: string }; Body: unknown }>(
    "/u/:token/uploads/init",
    async (req, reply) => {
      const link = await loadLink(req.params.token);
      if (!link) {
        return reply.status(404).send({ error: "not_found_or_expired" });
      }
      if (!isUnlocked(req, link)) {
        return reply.status(401).send({ error: "password_required" });
      }

      const body = uploadInitSchema.parse(req.body);
      // Record a clean type (e.g. "x.jpg" declared as text/html becomes
      // image/jpeg) and detect the kind on it. Bookkeeping, not protection:
      // a single PUT can still send any type, and nothing served depends on
      // it; see services/served-content-type.ts.
      for (const f of body.files) {
        f.mimeType = uploadContentType(f.filename, f.mimeType);
      }

      // Pro-File Limit: effektiv aus Tenant-Setting + Link-Override.
      // Link kann nur runter gehen, nie über Tenant (Validierung beim
      // Create/Patch). Hard-Cap greift OBEN als letzte Schutzlinie.
      const maxBytes = effectiveUploadLimitBytes({
        tenantMaxUploadMib: link.gallery.tenant.maxUploadMib,
        linkMaxFileBytes: link.maxFileBytes,
      });
      for (const f of body.files) {
        if (BigInt(f.sizeBytes) > maxBytes) {
          return reply.status(413).send({
            error: "file_too_large",
            message: `${f.filename}: max ${formatLimit(maxBytes)}`,
            limitBytes: maxBytes.toString(),
          });
        }
      }

      // Typ-Allowlist (identisch zum Studio-Upload).
      const allowedKinds = effectiveAllowedKinds(
        link.gallery.tenant.uploadAllowedKinds
      );
      for (const f of body.files) {
        const kind = detectFileKind(f.filename, f.mimeType);
        if (!isKindAllowed(kind, allowedKinds)) {
          return reply.status(415).send({
            error: "file_type_not_allowed",
            message: `${f.filename}: Dieser Dateityp ist nicht erlaubt.`,
            kind,
            allowedKinds,
          });
        }
      }

      const additionalBytes = body.files.reduce(
        (sum, f) => sum + BigInt(f.sizeBytes),
        0n
      );

      // Plan-Limit-Check für den Tenant (Billing-Check, identisch zum
      // Studio-Upload-Flow)
      if (config.BILLING_ENABLED) {
        const check = await checkStorageLimit(
          link.gallery.tenantId,
          additionalBytes
        );
        if (!check.ok) {
          // For a guest: nothing about the plan or the payments of the studio.
          return reply.status(402).send({
            error: "studio_uploads_closed",
            message: "Dieses Studio kann gerade keine Dateien annehmen. Bitte sag dort Bescheid.",
          });
        }
      }

      // File-Records anlegen + Presigned URLs erzeugen.
      // uploadedVia='upload_link', publicVisibility='hidden'.
      // Hinten anhängen statt sortIndex 0 (#71).
      let nextSortIndex = await nextFileSortIndex(prisma, link.galleryId);
      const rows = body.files.map((f) => {
        const id = randomUUID();
        return {
          id,
          galleryId: link.galleryId,
          sortIndex: nextSortIndex++,
          originalFilename: f.filename,
          // The address of a single PUT stays valid after completion, so it
          // never names the key of the original; see services/upload-finalize.ts.
          storageKey: uploadKey(
            originalKey({
              tenantId: link.gallery.tenantId,
              galleryId: link.galleryId,
              fileId: id,
              filename: f.filename,
            }),
            f.sizeBytes
          ),
          mimeType: f.mimeType,
          sizeBytes: BigInt(f.sizeBytes),
          kind: detectFileKind(f.filename, f.mimeType),
          status: "uploading",
          uploadedVia: "upload_link",
          uploadLinkId: link.id,
          publicVisibility: "hidden",
        };
      });

      // Per-Link-Limits (Anzahl, Gesamt-Bytes): counted together with open
      // uploads, atomically; see services/upload-link-limits.ts.
      const started = await startLinkUploads(link.id, rows);
      if (started === "link_gone") {
        return reply.status(404).send({ error: "not_found_or_expired" });
      }
      if (started !== "ok") {
        return reply.status(403).send({
          error: started,
          message: linkLimitMessage(started, link.maxFiles),
        });
      }

      const uploads = [];
      for (const [i, f] of body.files.entries()) {
        const { id: fileId, storageKey: key } = rows[i];

        if (f.sizeBytes <= MULTIPART_THRESHOLD) {
          const uploadUrl = await presignPut({
            key,
            contentType: f.mimeType,
            contentLength: f.sizeBytes,
          });
          uploads.push({
            fileId,
            method: "single" as const,
            uploadUrl,
            headers: { "Content-Type": f.mimeType },
          });
        } else {
          const { uploadId } = await createMultipartUpload({
            key,
            contentType: f.mimeType,
          });
          const totalParts = numberOfParts(f.sizeBytes);
          const partSize = chunkSizeBytes();
          const partUrls = [];
          for (let i = 1; i <= totalParts; i++) {
            const url = await presignUploadPart({
              key,
              uploadId,
              partNumber: i,
              sizeBytes: f.sizeBytes,
            });
            partUrls.push({ partNumber: i, uploadUrl: url });
          }
          uploads.push({
            fileId,
            method: "multipart" as const,
            uploadId,
            partSize,
            totalParts,
            parts: partUrls,
          });
        }
      }

      return reply.status(201).send({ uploads });
    }
  );

  // -------------------------------------------------------------------------
  // POST /u/:token/uploads/complete — Upload abschließen
  // -------------------------------------------------------------------------
  app.post<{ Params: { token: string }; Body: unknown }>(
    "/u/:token/uploads/complete",
    async (req, reply) => {
      const link = await loadLink(req.params.token);
      if (!link) {
        return reply.status(404).send({ error: "not_found_or_expired" });
      }
      if (!isUnlocked(req, link)) {
        return reply.status(401).send({ error: "password_required" });
      }

      const body = uploadCompleteSchema.parse(req.body);

      // File holen — muss zu DIESEM Link gehören, sonst 404
      // (Anti-Tampering: niemand soll fileIds anderer Links abschließen)
      const file = await prisma.file.findFirst({
        where: {
          id: body.fileId,
          uploadLinkId: link.id,
          galleryId: link.galleryId,
          publicVisibility: { not: "rejected" },
        },
        select: {
          id: true,
          storageKey: true,
          sizeBytes: true,
          kind: true,
          status: true,
          originalFilename: true,
        },
      });
      if (!file) return reply.status(404).send({ error: "not_found" });
      if (file.status !== "uploading") {
        return { fileId: file.id, status: file.status };
      }

      const upload = {
        ...file,
        galleryId: link.galleryId,
        tenantId: link.gallery.tenantId,
      };
      // The file is no longer "uploading": completed (or failed) by a
      // parallel request, or removed; answer with what it is now.
      const answerCurrent = async () => {
        const current = await prisma.file.findUnique({
          where: { id: file.id },
          select: { status: true },
        });
        if (!current) return reply.status(404).send({ error: "not_found" });
        return { fileId: file.id, status: current.status };
      };

      // Multipart abschließen, falls nötig
      if (body.parts && body.parts.length > 0) {
        const uploadId = req.headers["x-upload-id"] as string;
        if (!(await assembleUpload(upload, uploadId, body.parts))) {
          return reply
            .status(500)
            .send({ error: "multipart_failed", fileId: file.id });
        }
      }

      // The link's limits and counters use the declared size; make sure
      // that is what was stored (see services/upload-verify.ts).
      const sizeCheck = await checkUploadedSize(file.storageKey, file.sizeBytes);
      if (!sizeCheck.ok) {
        if (!(await rejectUpload(upload, sizeCheck))) return answerCurrent();
        return reply
          .status(400)
          .send({ error: sizeCheck.error, fileId: file.id });
      }
      upload.storageKey = await takeOverDirectUpload(upload, sizeCheck);

      // Claim the file (uploading -> processing) and count it against the
      // link's limits in one transaction. Init has reserved the room, but the
      // studio may have lowered the limits since: the counter update only
      // matches while the file still fits, and the claim makes sure a file
      // is counted once even if it is completed twice in parallel.
      let outcome: "counted" | "already_claimed" | "no_room";
      try {
        outcome = await prisma.$transaction(async (tx) => {
          const claimed = await tx.file.updateMany({
            where: { id: file.id, status: "uploading" },
            data: { status: "processing" },
          });
          if (claimed.count === 0) return "already_claimed" as const;

          const counted = await tx.uploadLink.updateMany({
            where: {
              id: link.id,
              ...(link.maxFiles !== null && {
                uploadCount: { lte: link.maxFiles - 1 },
              }),
              ...(link.maxBytesTotal !== null && {
                bytesUploaded: { lte: link.maxBytesTotal - file.sizeBytes },
              }),
            },
            data: {
              uploadCount: { increment: 1 },
              bytesUploaded: { increment: file.sizeBytes },
              lastUploadAt: new Date(),
            },
          });
          // Roll the claim back: the file is not taken.
          if (counted.count === 0) throw new LinkHasNoRoom();
          return "counted" as const;
        });
      } catch (err) {
        if (!(err instanceof LinkHasNoRoom)) throw err;
        outcome = "no_room";
      }

      if (outcome === "already_claimed") {
        return answerCurrent();
      }

      if (outcome === "no_room") {
        const fresh = await prisma.uploadLink.findUnique({
          where: { id: link.id },
          select: { uploadCount: true },
        });
        // The link was deleted meanwhile: that is not a full link. Leave
        // the file and its object alone.
        if (!fresh) {
          return reply.status(404).send({ error: "not_found_or_expired" });
        }
        const error =
          link.maxFiles !== null && fresh.uploadCount + 1 > link.maxFiles
            ? ("link_file_limit_reached" as const)
            : ("link_size_limit_reached" as const);
        await rejectUpload(upload, {
          ok: false,
          error,
          // checkUploadedSize confirmed the stored size.
          actualBytes: file.sizeBytes,
          // The version of the object checked above, unless it was moved.
          versionId:
            upload.storageKey === file.storageKey ? sizeCheck.versionId : undefined,
        });
        // Same texts as in init: the upload page shows `message` to the guest.
        const message = linkLimitMessage(error, link.maxFiles);
        return reply.status(403).send({ error, message, fileId: file.id });
      }

      // Studio-Benachrichtigung (gebündelt/gethrottlet, fire-and-forget).
      void notifyUploadReceived({ uploadLinkId: link.id });

      // Realtime-Pushes an den Studio-Browser (oder Customer-Browser,
      // aber Customer sieht das File eh nicht weil publicVisibility=hidden)
      publish(link.galleryId, {
        type: "file.status",
        fileId: file.id,
        status: "processing",
      });
      publish(link.galleryId, {
        type: "upload_link.received",
        fileId: file.id,
        uploadLinkId: link.id,
        filename: file.originalFilename,
      });

      // Zum endgültigen Key kopieren und Worker-Job enqueuen
      await startProcessing(upload);

      return { fileId: file.id, status: "processing" };
    }
  );

  // -------------------------------------------------------------------------
  // POST /u/:token/uploads/:fileId/resign — Presigned URLs neu ausstellen
  // -------------------------------------------------------------------------
  // Analog zum Studio-Resign (POST /uploads/:fileId/resign), aber via
  // Upload-Link-Token authentifiziert. Use-Case identisch: bei sehr
  // langen Uploads ueber langsame Netze laufen die Original-Signatures
  // (TTL 1h) ab, oder transiente Network-Probleme machen die alten
  // URLs unbrauchbar.
  //
  // Wichtige Constraint: das File muss tatsaechlich zu diesem Upload-
  // Link gehoeren — sonst koennte jemand mit einem Link Files aus
  // anderen Sessions resignen. uploadLinkId-Check im findFirst.
  app.post<{ Params: { token: string; fileId: string } }>(
    "/u/:token/uploads/:fileId/resign",
    async (req, reply) => {
      const link = await loadLink(req.params.token);
      if (!link) {
        return reply.status(404).send({ error: "not_found_or_expired" });
      }
      if (!isUnlocked(req, link)) {
        return reply.status(401).send({ error: "password_required" });
      }
      const body = (req.body ?? {}) as {
        uploadId?: string;
        partNumbers?: number[];
      };

      const file = await prisma.file.findFirst({
        where: {
          id: req.params.fileId,
          uploadLinkId: link.id,
          publicVisibility: { not: "rejected" },
        },
      });
      if (!file) {
        return reply.status(404).send({ error: "not_found" });
      }
      if (file.status !== "uploading") {
        return reply.status(409).send({
          error: "not_uploadable",
          status: file.status,
        });
      }

      // Record activity, as the studio resign does: the stale upload sweep
      // (services/stale-uploads.ts) gives up uploads by their last
      // updatedAt. Conditional on "uploading": if the row was swept or
      // completed in the meantime, hand out no new URLs.
      const touched = await prisma.file.updateMany({
        where: { id: file.id, uploadLinkId: link.id, status: "uploading" },
        data: { updatedAt: new Date() },
      });
      if (touched.count === 0) {
        return reply.status(409).send({ error: "not_uploadable" });
      }

      if (Number(file.sizeBytes) <= MULTIPART_THRESHOLD) {
        // Rows created before init normalised the type may still hold an
        // active one; clean it up. As at init this only keeps the row tidy:
        // presignPut does not bind content-type into the signature.
        const contentType = uploadContentType(file.originalFilename, file.mimeType);
        if (contentType !== file.mimeType) {
          await prisma.file.update({
            where: { id: file.id },
            data: { mimeType: contentType },
          });
        }
        const uploadUrl = await presignPut({
          key: file.storageKey,
          contentType,
          contentLength: Number(file.sizeBytes),
        });
        return {
          fileId: file.id,
          method: "single" as const,
          uploadUrl,
          headers: { "Content-Type": contentType },
        };
      }

      if (typeof body.uploadId !== "string" || !body.uploadId.trim()) {
        return reply.status(400).send({
          error: "missing_upload_id",
          message: "uploadId required for multipart resign",
        });
      }

      const totalParts = numberOfParts(Number(file.sizeBytes));
      const partSize = chunkSizeBytes();
      const wanted =
        body.partNumbers && body.partNumbers.length > 0
          ? body.partNumbers
          : Array.from({ length: totalParts }, (_, i) => i + 1);

      const parts: { partNumber: number; uploadUrl: string }[] = [];
      for (const partNumber of wanted) {
        // From the client, like uploadId: only ever sign a real part number.
        if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > totalParts) continue;
        const url = await presignUploadPart({
          key: file.storageKey,
          uploadId: body.uploadId,
          partNumber,
          sizeBytes: Number(file.sizeBytes),
        });
        parts.push({ partNumber, uploadUrl: url });
      }

      return {
        fileId: file.id,
        method: "multipart" as const,
        uploadId: body.uploadId,
        partSize,
        totalParts,
        parts,
      };
    }
  );
}

// ---------------------------------------------------------------------------
// rejectFile — gemeinsamer Helper für Single- und Bulk-Reject
// ---------------------------------------------------------------------------
//   1. DB row: publicVisibility="rejected" plus the audit fields, under a
//      lock on the row and only while the upload is still pending and not
//      part of a print order. Checkout locks the row too and orders only
//      visible photos (lockOrderableFiles in services/print/orders.ts), so a
//      photo is either ordered or rejected, never both.
//   2. Only then remove original and renditions from storage. What cannot be
//      removed is logged with its key (services/file-deletion.ts).
//   3. Audit-Log-Eintrag schreiben.
//   4. WS-Event 'file.visibility' pushen damit Studio-Tabs live updaten.
//
// Returns false, and changes nothing, when the file can no longer be
// rejected.
//
// Wir LÖSCHEN die Rendition-Rows ABSICHTLICH nicht — die haben kein
// publicVisibility-Konzept und werden ohne ihr S3-Backing einfach 404en
// wenn jemand versucht zu lesen. Das passiert aber gar nicht, weil der
// Customer-Endpoint nur visible-Files liefert. Im Studio zeigen wir kein
// Thumbnail mehr (file.thumbUrl im Mapping = null wenn rendition fehlt
// oder presignGet fehlschlägt). Saubere DB-Hygiene wäre die Rendition-
// Rows zu löschen, aber dann kollidiert es mit gleichzeitigen Worker-
// Tasks die Renditions schreiben. They go when the file row is deleted.
interface RejectFileOpts {
  file: StoredFile;
  reason: string | null;
  actorUserId: string | null;
  tenantId: string;
  ipAddress: string;
  bulk?: boolean;
}

const FILE_NOT_PENDING = {
  error: "file_not_pending",
  message: "This upload is not waiting for approval (any more).",
};

async function rejectFile(opts: RejectFileOpts): Promise<boolean> {
  const { id: fileId, galleryId } = opts.file;

  // 1) DB
  const rejected = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "files" WHERE "id" = ${fileId}::uuid FOR UPDATE`;
    if ((await findOrderedFiles([fileId], tx)).length > 0) return false;
    const { count } = await tx.file.updateMany({
      where: { id: fileId, publicVisibility: "hidden" },
      data: {
        publicVisibility: "rejected",
        rejectedAt: new Date(),
        rejectedBy: opts.actorUserId,
        rejectedReason: opts.reason,
      },
    });
    return count === 1;
  });
  if (!rejected) return false;

  // 2) S3
  await deleteFileObjects([opts.file]);

  // 3) Audit
  await logEvent({
    tenantId: opts.tenantId,
    actorType: "user",
    actorId: opts.actorUserId,
    action: "file.reject",
    targetType: "upload_link",
    payload: {
      galleryId,
      fileId,
      reason: opts.reason,
      bulk: opts.bulk ?? false,
    },
    ipAddress: opts.ipAddress,
  });

  // 4) WS-Push damit andere Studio-Tabs den State live sehen
  publish(galleryId, {
    type: "file.visibility",
    fileId,
    publicVisibility: "rejected",
  });
  return true;
}
