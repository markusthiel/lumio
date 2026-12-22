/**
 * Lumio API — File & Upload Routes
 *
 * Upload-Flow:
 *   1. POST /uploads/init       → Browser meldet n Files an.
 *                                 API legt File-Records (status=uploading) an
 *                                 und gibt Presigned URLs zurück.
 *                                 Für Files > 100 MB: Multipart-Init mit Part-URLs.
 *   2. (Browser PUT direkt zu S3)
 *   3. POST /uploads/complete   → Browser meldet Fertigstellung. API
 *                                 vervollständigt ggf. Multipart-Upload, setzt
 *                                 status=processing und feuert Worker-Job.
 *
 * Datei-Operationen:
 *   GET    /files/:id/download  — Original-Download (Presigned redirect)
 *   DELETE /files/:id           — File löschen
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { prisma } from "../db.js";
import { contentDisposition, sanitizeOriginalFilename } from "../lib/filename.js";
import { config } from "../config.js";
import { detectFileKind } from "../services/filekind.js";
import { uploadContentType } from "../services/served-content-type.js";
import { effectiveAllowedKinds, isKindAllowed } from "../services/upload-allow.js";
import {
  effectiveUploadLimitBytes,
  formatLimit,
} from "../services/upload-limit.js";
import { deleteFiles, fileHasPrintOrders } from "../services/file-deletion.js";
import { galleriesShowingFiles, invalidateZipCacheForGallery } from "../services/zip-cache.js";
import {
  originalKey,
  uploadKey,
  presignPut,
  presignGet,
  createMultipartUpload,
  presignUploadPart,
  abortMultipartUpload,
  numberOfParts,
  chunkSizeBytes,
  MULTIPART_THRESHOLD,
} from "../services/storage.js";
import { enqueue, Queues } from "../services/queue.js";
import { publish } from "../services/events.js";
import { logEvent } from "../services/audit.js";
import { checkStorageLimit } from "../services/usage.js";
import { checkUploadedSize, rejectUpload } from "../services/upload-verify.js";
import {
  assembleUpload,
  startProcessing,
  takeOverDirectUpload,
} from "../services/upload-finalize.js";
import { galleryAccessWhere, canAccessGallery } from "../lib/gallery-access.js";
import {
  FILE_ORDER_BY,
  FILE_SORT_KEYS,
  nextFileSortIndex,
  sortFilesBy,
  type FileSortKey,
} from "../services/file-order.js";

const MAX_FILES_PER_INIT = 1000;

const uploadInitSchema = z.object({
  galleryId: z.string().uuid(),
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
  // Tags, die allen Dateien dieses Uploads direkt zugewiesen werden
  // (#98). Optional — ältere Clients schicken nichts.
  tagIds: z.array(z.string().uuid()).max(50).optional(),
});

const uploadCompleteSchema = z.object({
  fileId: z.string().uuid(),
  // Bei Multipart: ETags der Parts vom Browser
  parts: z
    .array(
      z.object({
        partNumber: z.number().int().positive(),
        eTag: z.string().min(1),
      })
    )
    .optional(),
});

const uploadFailureSchema = z.object({
  kind: z.enum(["network", "http", "stall", "etag", "other"]),
  httpStatus: z.number().int().min(100).max(599).optional(),
  targetHost: z.string().max(255).optional(),
  pageHost: z.string().max(255).optional(),
  message: z.string().max(300).optional(),
});

/** Kurzer Diagnose-Hinweis fürs Log, damit man nicht raten muss. */
export function uploadFailureHint(f: {
  kind: string;
  httpStatus?: number;
  targetHost?: string;
  pageHost?: string;
}): string | undefined {
  if (f.kind === "network") {
    return `Browser blocked or lost the request to ${f.targetHost ?? "storage"}. Most common cause: the bucket's CORS rule doesn't allow the origin https://${f.pageHost ?? "?"} (see docs/STORAGE.md).`;
  }
  if (f.kind === "etag") {
    return "Storage did not expose the ETag header — add ETag to the bucket's CORS ExposeHeaders.";
  }
  if (f.kind === "http" && (f.httpStatus === 403 || f.httpStatus === 400)) {
    return "Storage rejected the signed URL — check S3 credentials, clock skew and S3_PUBLIC_URL.";
  }
  if (f.kind === "stall") return "No upload progress for 30 s — slow or interrupted connection.";
  return undefined;
}

export async function registerFileRoutes(app: FastifyInstance) {
  // -------------------------------------------------------------------------
  // POST /uploads/init
  // -------------------------------------------------------------------------
  app.post("/uploads/init", async (req, reply) => {
    const s = req.requireAuth();
    const body = uploadInitSchema.parse(req.body);
    // Record a clean type (e.g. "x.jpg" declared as text/html becomes
    // image/jpeg) and detect the kind on it. Bookkeeping, not protection:
    // a single PUT can still send any type, and nothing served depends on
    // it; see services/served-content-type.ts.
    for (const f of body.files) {
      f.mimeType = uploadContentType(f.filename, f.mimeType);
    }

    // Gallery-Ownership + Tenant-Settings in einem Query — wir brauchen
    // maxUploadMib für die Limit-Berechnung.
    const gallery = await prisma.gallery.findFirst({
      where: {
        id: body.galleryId,
        tenantId: req.tenantId,
        ...galleryAccessWhere(s),
      },
      select: {
        id: true,
        kind: true,
        tenant: { select: { maxUploadMib: true, uploadAllowedKinds: true } },
      },
    });
    if (!gallery) {
      return reply
        .status(404)
        .send({ error: "gallery_not_found", message: "Gallery not found" });
    }
    // Sammelgalerien (#104) haben keine eigenen Dateien.
    if (gallery.kind === "collection") {
      return reply.status(409).send({
        error: "collection_gallery",
        message: "Collection galleries reference files from other galleries; upload there.",
      });
    }

    // Effektives Pro-File-Limit aus Tenant-Settings + ENV-Default +
    // Hard-Cap. Studio-Uploads kennen keinen Upload-Link, daher kein
    // linkMaxFileBytes.
    const maxBytes = effectiveUploadLimitBytes({
      tenantMaxUploadMib: gallery.tenant.maxUploadMib,
    });
    for (const f of body.files) {
      if (BigInt(f.sizeBytes) > maxBytes) {
        return reply.status(413).send({
          error: "file_too_large",
          message: `File ${f.filename} exceeds limit of ${formatLimit(maxBytes)}`,
          limitBytes: maxBytes.toString(),
        });
      }
    }

    // Typ-Allowlist: nur erlaubte Datei-Arten annehmen. Effektiv aus
    // Tenant-Setting (Override) oder ENV-Default.
    const allowedKinds = effectiveAllowedKinds(
      gallery.tenant.uploadAllowedKinds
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

    // Plan-Limit-Check: Speicher reicht aus? Nur wenn Billing aktiv
    // ist (sonst — z.B. selbst-gehostete Instanz — gibt's keine Limits).
    // additionalBytes summiert ALLE Files dieses Init-Calls, weil das
    // Frontend potenziell mehrere Files in einem Batch hochlädt.
    if (config.BILLING_ENABLED && req.tenantId) {
      const additionalBytes = body.files.reduce(
        (sum, f) => sum + BigInt(f.sizeBytes),
        0n
      );
      const check = await checkStorageLimit(req.tenantId, additionalBytes);
      if (!check.ok) {
        return reply.status(402).send(check);
      }
    }

    // Upload-Tags (#98): nur Tags des eigenen Tenants. Unbekannte IDs
    // lehnen wir ab statt sie still zu ignorieren — sonst fehlen Tags,
    // ohne dass es jemand merkt.
    const tagIds = [...new Set(body.tagIds ?? [])];
    if (tagIds.length > 0) {
      const found = await prisma.tag.count({
        where: { id: { in: tagIds }, tenantId: req.tenantId },
      });
      if (found !== tagIds.length) {
        return reply
          .status(400)
          .send({ error: "tag_not_found", message: "Unknown tag" });
      }
    }

    // Per File: Record anlegen + Presigned URL(s) erzeugen
    const uploads = [];
    // Neue Files hinten anhängen, in der Reihenfolge des Init-Calls (#71).
    let nextSortIndex = await nextFileSortIndex(prisma, gallery.id);
    for (const f of body.files) {
      const kind = detectFileKind(f.filename, f.mimeType);

      // Wir legen den File-Record erst an, weil wir die fileId für den
      // S3-Key brauchen.
      const fileRow = await prisma.file.create({
        data: {
          galleryId: gallery.id,
          sortIndex: nextSortIndex++,
          originalFilename: f.filename,
          storageKey: "", // wird im nächsten Schritt gesetzt
          mimeType: f.mimeType,
          sizeBytes: BigInt(f.sizeBytes),
          kind,
          status: "uploading",
        },
      });

      // The address of a single PUT stays valid after completion, so it never
      // names the key of the original; see services/upload-finalize.ts.
      const key = uploadKey(
        originalKey({
          tenantId: req.tenantId,
          galleryId: gallery.id,
          fileId: fileRow.id,
          filename: f.filename,
        }),
        f.sizeBytes
      );

      await prisma.file.update({
        where: { id: fileRow.id },
        data: { storageKey: key },
      });

      if (tagIds.length > 0) {
        await prisma.fileTag.createMany({
          data: tagIds.map((tagId) => ({ fileId: fileRow.id, tagId })),
          skipDuplicates: true,
        });
      }

      // Single vs. Multipart entscheiden
      if (f.sizeBytes <= MULTIPART_THRESHOLD) {
        const uploadUrl = await presignPut({
          key,
          contentType: f.mimeType,
          contentLength: f.sizeBytes,
        });
        uploads.push({
          fileId: fileRow.id,
          method: "single" as const,
          uploadUrl,
          // Browser sendet diese Headers beim PUT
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
          fileId: fileRow.id,
          method: "multipart" as const,
          uploadId,
          partSize,
          totalParts,
          parts: partUrls,
        });
      }
    }

    return reply.status(201).send({ galleryId: gallery.id, uploads });
  });

  // -------------------------------------------------------------------------
  // POST /uploads/complete
  // -------------------------------------------------------------------------
  app.post("/uploads/complete", async (req, reply) => {
    const s = req.requireAuth();
    const body = uploadCompleteSchema.parse(req.body);

    // File holen und Gallery-Ownership prüfen
    const file = await prisma.file.findFirst({
      where: { id: body.fileId },
      include: {
        gallery: { select: { id: true, tenantId: true, ownerId: true, collaborators: { select: { userId: true } } } },
      },
    });
    if (
      !file ||
      file.gallery.tenantId !== req.tenantId ||
      !canAccessGallery(s, file.gallery)
    ) {
      return reply.status(404).send({ error: "not_found" });
    }
    if (file.status !== "uploading") {
      // Idempotent: Wiederholungen ignorieren, sobald wir mal bei processing/ready sind
      return { fileId: file.id, status: file.status };
    }

    const upload = { ...file, tenantId: file.gallery.tenantId };
    // The file was taken by a parallel request, or removed by the sweep of
    // stale uploads: answer with what it is now.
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
      // Die Upload-ID kommt via Header
      const uploadId = req.headers["x-upload-id"] as string;
      if (!(await assembleUpload(upload, uploadId, body.parts))) {
        return reply
          .status(500)
          .send({ error: "multipart_failed", fileId: file.id });
      }
    }

    // Limits and quota were checked against the size the client declared;
    // make sure that is what was stored (see services/upload-verify.ts).
    const sizeCheck = await checkUploadedSize(file.storageKey, file.sizeBytes);
    if (!sizeCheck.ok) {
      if (!(await rejectUpload(upload, sizeCheck))) return answerCurrent();
      return reply
        .status(400)
        .send({ error: sizeCheck.error, fileId: file.id });
    }
    const storageKey = await takeOverDirectUpload(upload, sizeCheck);

    // Status auf processing setzen
    const claimed = await prisma.file.updateMany({
      where: { id: file.id, status: "uploading" },
      data: { status: "processing" },
    });
    if (claimed.count === 0) return answerCurrent();
    publish(file.gallery.id, {
      type: "file.status",
      fileId: file.id,
      status: "processing",
    });

    // Zum endgültigen Key kopieren und Worker-Job in passenden Stream legen
    await startProcessing({ ...upload, storageKey });

    // ZIP-Cache invalidieren — neues File ist in der Galerie, alte
    // ZIPs hätten es nicht drin. Beim nächsten Customer-Download
    // wird neu gebaut. Wir machen das schon hier statt erst beim
    // process_*-Worker-Erfolg, weil der File-Eintrag jetzt zwar
    // status=processing hat (also noch nicht in den ZIP-Where-
    // Clauses, die nur status='ready' wollen), aber sobald
    // er ready wird, ist's konsistent — und Customer-Downloads
    // während processing sind ohnehin selten.
    await invalidateZipCacheForGallery(file.gallery.id, {
      log: app.log,
      reason: "file_uploaded",
    });

    return { fileId: file.id, status: "processing" };
  });

  // -------------------------------------------------------------------------
  // POST /uploads/:fileId/resign
  // -------------------------------------------------------------------------
  // Erzeugt neue presigned URLs für ein File, das noch in status='uploading'
  // hängt. Use-Cases:
  //   - Presigned URL ist abgelaufen (Standard-TTL 1h). Bei sehr großen
  //     Batches (1000 Files mit hoher MB-Größe) kann die letzte URL
  //     länger als 1h auf ihren Slot warten.
  //   - Network-Glitch hat das XHR gekillt, Browser will retry, aber
  //     die alte URL ist potentiell schon teilweise konsumiert (S3
  //     verträgt das eigentlich — aber bei Multipart bleibt eine alte
  //     uploadId, die müssen wir behalten und nur frische Part-URLs
  //     bekommen).
  //
  // Bei Multipart: Client schickt die uploadId mit (sie ist nur im
  // Browser-Memory, nicht in der DB), Backend signiert dieselben
  // Parts neu. Wenn Client nur einzelne Parts retryen will, kann er
  // `partNumbers` mitschicken — sonst kriegt er für alle Parts neue URLs.
  // -------------------------------------------------------------------------
  // POST /uploads/:fileId/failed
  // -------------------------------------------------------------------------
  // Der Browser meldet einen endgültig gescheiterten Upload. Die Datei geht
  // direkt vom Browser zum Storage — blockt der Browser den PUT (typisch:
  // CORS-Regel am Bucket kennt die Origin nicht, z.B. eine Custom-Domain),
  // kommt weder bei Lumio noch beim Storage eine Anfrage an. Ohne diese
  // Meldung wäre der Fehler nur in den DevTools des Nutzers sichtbar.
  // Reines Logging: der File-Status bleibt unverändert, ein Retry über
  // /resign ist weiterhin möglich.
  app.post<{ Params: { fileId: string } }>(
    "/uploads/:fileId/failed",
    { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const s = req.requireAuth();
      const body = uploadFailureSchema.safeParse(req.body ?? {});
      if (!body.success) return reply.status(400).send({ error: "invalid_body" });

      const file = await prisma.file.findFirst({
        where: { id: req.params.fileId },
        select: {
          id: true,
          originalFilename: true,
          sizeBytes: true,
          galleryId: true,
          gallery: { select: { tenantId: true, ownerId: true, collaborators: { select: { userId: true } } } },
        },
      });
      if (
        !file ||
        file.gallery.tenantId !== req.tenantId ||
        !canAccessGallery(s, file.gallery)
      ) {
        return reply.status(404).send({ error: "not_found" });
      }

      const b = body.data;
      req.log.warn(
        {
          tenantId: req.tenantId,
          galleryId: file.galleryId,
          fileId: file.id,
          filename: file.originalFilename,
          sizeBytes: Number(file.sizeBytes),
          kind: b.kind,
          httpStatus: b.httpStatus,
          targetHost: b.targetHost,
          pageHost: b.pageHost,
          clientMessage: b.message,
          hint: uploadFailureHint(b),
        },
        "upload failed in browser",
      );
      return reply.status(204).send();
    },
  );

  app.post<{ Params: { fileId: string } }>(
    "/uploads/:fileId/resign",
    async (req, reply) => {
      const s = req.requireAuth();
      const body = (req.body ?? {}) as {
        uploadId?: string;
        partNumbers?: number[];
      };

      const file = await prisma.file.findFirst({
        where: { id: req.params.fileId },
        include: {
          gallery: { select: { tenantId: true, ownerId: true, collaborators: { select: { userId: true } } } },
        },
      });
      if (
        !file ||
        file.gallery.tenantId !== req.tenantId ||
        !canAccessGallery(s, file.gallery)
      ) {
        return reply.status(404).send({ error: "not_found" });
      }
      if (file.status !== "uploading") {
        // Schon fertig oder failed — nicht resignbar
        return reply.status(409).send({
          error: "not_uploadable",
          status: file.status,
        });
      }

      // Record activity: the stale upload sweep (services/stale-uploads.ts)
      // gives up uploads by their last updatedAt, so a client that is still
      // re-signing keeps its upload. Conditional on "uploading": if the row
      // was swept or completed in the meantime, hand out no new URLs.
      const touched = await prisma.file.updateMany({
        where: { id: file.id, status: "uploading" },
        data: { updatedAt: new Date() },
      });
      if (touched.count === 0) {
        return reply.status(409).send({ error: "not_uploadable" });
      }

      // Single oder Multipart? Wir entscheiden anhand der File-Größe,
      // genauso wie beim Init.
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

      // Multipart: braucht uploadId vom Client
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

  // -------------------------------------------------------------------------
  // GET /files/:id/download — Original-Download
  // -------------------------------------------------------------------------
  app.get<{ Params: { id: string } }>(
    "/files/:id/download",
    async (req, reply) => {
      const s = req.requireAuth();
      const file = await prisma.file.findFirst({
        where: { id: req.params.id },
        include: {
          gallery: { select: { tenantId: true, ownerId: true, collaborators: { select: { userId: true } } } },
        },
      });
      if (
        !file ||
        file.gallery.tenantId !== req.tenantId ||
        !canAccessGallery(s, file.gallery)
      ) {
        return reply.status(404).send({ error: "not_found" });
      }

      const url = await presignGet({
        key: file.storageKey,
        responseContentDisposition: contentDisposition("attachment", file.originalFilename),
      });
      return reply.redirect(url);
    }
  );

  // -------------------------------------------------------------------------
  // DELETE /files/:id
  // -------------------------------------------------------------------------
  app.delete<{ Params: { id: string } }>("/files/:id", async (req, reply) => {
    const s = req.requireAuth();
    const file = await prisma.file.findFirst({
      where: { id: req.params.id },
      include: {
        renditions: { select: { storageKey: true } },
        gallery: { select: { tenantId: true, ownerId: true, collaborators: { select: { userId: true } } } },
      },
    });
    if (
      !file ||
      file.gallery.tenantId !== req.tenantId ||
      !canAccessGallery(s, file.gallery)
    ) {
      return reply.status(404).send({ error: "not_found" });
    }

    // Before the delete: it also removes the collection links.
    const zipGalleries = await galleriesShowingFiles(file.galleryId, [file.id]);
    const deletion = await deleteFiles([file]);
    if (!deletion.ok) {
      return reply.status(409).send(fileHasPrintOrders(deletion.ordered));
    }
    void abortMultipartUpload;

    // ZIP-Cache invalidieren — gelöschtes File darf in keinem
    // existierenden ZIP mehr referenziert sein, sonst würde der
    // Worker beim nächsten Re-Build mit NoSuchKey skippen oder ein
    // alter ZIP-Cache würde den toten storageKey enthalten.
    await invalidateZipCacheForGallery(zipGalleries, {
      log: app.log,
      reason: "file_deleted",
    });

    await logEvent({
      tenantId: req.tenantId,
      actorType: "user",
      actorId: s.user.id,
      action: "file.delete",
      targetType: "file",
      targetId: file.id,
      payload: { galleryId: file.galleryId, filename: file.originalFilename },
      ipAddress: req.ip,
    });

    return reply.status(204).send();
  });

  // -------------------------------------------------------------------------
  // POST /files/bulk-action
  // -------------------------------------------------------------------------
  // Massenoperationen auf File-Sets innerhalb EINER Galerie. Verlangt
  // immer galleryId + fileIds — wir prüfen den Ownership einmal an der
  // Galerie statt pro File (deutlich schneller bei großen Sets).
  //
  // Actions:
  //   - delete         : DB-Rows + S3-Objekte löschen (409, wenn eine
  //                      Datei in einer Druckbestellung steckt)
  //   - hide           : status = 'hidden' (für Kunden unsichtbar)
  //   - show           : status = 'ready' (Re-Aktivierung)
  //   - assign_tag     : Tag (tagId) auf alle Files setzen — idempotent
  //   - remove_tag     : Tag (tagId) von allen Files entfernen
  //   - move_to_section: sectionId | null setzen (null = aus Section
  //                      raus zurück in den Default-Bucket)
  app.post<{
    Body: {
      galleryId: string;
      fileIds: string[];
      action: "delete" | "hide" | "show" | "assign_tag" | "remove_tag" | "move_to_section";
      tagId?: string;
      sectionId?: string | null;
    };
  }>("/files/bulk-action", async (req, reply) => {
    const s = req.requireAuth();
    const body = req.body;

    const VALID_ACTIONS = [
      "delete",
      "hide",
      "show",
      "assign_tag",
      "remove_tag",
      "move_to_section",
    ];
    if (
      !body ||
      typeof body.galleryId !== "string" ||
      !Array.isArray(body.fileIds) ||
      body.fileIds.length === 0 ||
      body.fileIds.length > 500 ||
      !VALID_ACTIONS.includes(body.action)
    ) {
      return reply.status(400).send({ error: "bad_request" });
    }
    // Action-spezifische Parameter validieren
    if (
      (body.action === "assign_tag" || body.action === "remove_tag") &&
      typeof body.tagId !== "string"
    ) {
      return reply
        .status(400)
        .send({ error: "tag_id_required", message: "tagId fehlt fuer Tag-Aktion." });
    }
    if (
      body.action === "move_to_section" &&
      body.sectionId !== null &&
      typeof body.sectionId !== "string"
    ) {
      return reply
        .status(400)
        .send({ error: "section_id_required", message: "sectionId fehlt (null erlaubt fuer 'kein Section')." });
    }
    // Alle fileIds müssen UUIDs sein, sonst SQL-Injection-Risiko bei
    // Prisma `in` ist zwar abgedeckt, aber wir wollen auch dumme
    // Tippfehler abfangen
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!body.fileIds.every((id) => uuidRe.test(id))) {
      return reply.status(400).send({ error: "bad_file_id" });
    }

    // Ownership-Check
    const gallery = await prisma.gallery.findFirst({
      where: {
        id: body.galleryId,
        tenantId: req.tenantId,
        ...galleryAccessWhere(s),
      },
      select: { id: true },
    });
    if (!gallery) {
      return reply.status(404).send({ error: "not_found" });
    }

    // Nur Files, die zu dieser Galerie gehören — auch wenn jemand
    // fremde IDs reinmogeln würde, gibt's hier keinen Treffer
    const files = await prisma.file.findMany({
      where: {
        id: { in: body.fileIds },
        galleryId: gallery.id,
      },
      include: {
        renditions: { select: { storageKey: true } },
      },
    });
    if (files.length === 0) {
      return { affected: 0 };
    }

    if (body.action === "delete") {
      const zipGalleries = await galleriesShowingFiles(
        gallery.id,
        files.map((f) => f.id)
      );
      // All or nothing: one photo in a print order refuses the whole call,
      // the answer names the photos to deselect.
      const result = await deleteFiles(files);
      if (!result.ok) {
        return reply.status(409).send(fileHasPrintOrders(result.ordered));
      }
      for (const f of files) {
        publish(gallery.id, { type: "file.deleted", fileId: f.id });
      }
      await invalidateZipCacheForGallery(zipGalleries, {
        log: app.log,
        reason: `bulk_delete_${result.count}`,
      });
      await logEvent({
        tenantId: req.tenantId,
        actorType: "user",
        actorId: s.user.id,
        action: "file.bulk",
        targetType: "gallery",
        targetId: gallery.id,
        payload: { op: "delete", count: result.count },
        ipAddress: req.ip,
      });
      return { affected: result.count };
    }

    // assign_tag — Tag zu allen Files hinzufuegen. Idempotent: bestehende
    // (fileId, tagId) Joins werden via skipDuplicates uebersprungen.
    if (body.action === "assign_tag") {
      const tag = await prisma.tag.findFirst({
        where: { id: body.tagId, tenantId: req.tenantId },
        select: { id: true },
      });
      if (!tag) return reply.status(404).send({ error: "tag_not_found" });
      const created = await prisma.fileTag.createMany({
        data: files.map((f) => ({ fileId: f.id, tagId: tag.id })),
        skipDuplicates: true,
      });
      await logEvent({
        tenantId: req.tenantId,
        actorType: "user",
        actorId: s.user.id,
        action: "file.bulk",
        targetType: "gallery",
        targetId: gallery.id,
        payload: {
          op: "assign_tag",
          tagId: tag.id,
          requested: files.length,
          newJoins: created.count,
        },
        ipAddress: req.ip,
      });
      return {
        affected: files.length,
        // Aufrufer erkennt an created.count wie viele Files den Tag
        // wirklich neu bekommen haben (vs. hatten ihn schon)
        newJoins: created.count,
      };
    }

    // remove_tag — Tag von allen Files entfernen. Tag-Row bleibt.
    if (body.action === "remove_tag") {
      const result = await prisma.fileTag.deleteMany({
        where: {
          fileId: { in: files.map((f) => f.id) },
          tagId: body.tagId,
        },
      });
      await logEvent({
        tenantId: req.tenantId,
        actorType: "user",
        actorId: s.user.id,
        action: "file.bulk",
        targetType: "gallery",
        targetId: gallery.id,
        payload: {
          op: "remove_tag",
          tagId: body.tagId,
          count: result.count,
        },
        ipAddress: req.ip,
      });
      return { affected: result.count };
    }

    // move_to_section — sectionId | null setzen. Bei null: aus Section
    // raus zurueck in den Default-Bucket der Galerie.
    if (body.action === "move_to_section") {
      if (body.sectionId !== null && typeof body.sectionId === "string") {
        // Section muss zur gleichen Galerie gehoeren
        const section = await prisma.gallerySection.findFirst({
          where: { id: body.sectionId, galleryId: gallery.id },
          select: { id: true },
        });
        if (!section) {
          return reply
            .status(404)
            .send({ error: "section_not_found" });
        }
      }
      const result = await prisma.file.updateMany({
        where: {
          id: { in: files.map((f) => f.id) },
          galleryId: gallery.id,
        },
        data: { sectionId: body.sectionId ?? null },
      });
      // Kein SSE-publish hier — GalleryEvent kennt 'file.section_changed'
      // noch nicht. Frontend lädt nach Bulk-Aktion ohnehin die Galerie
      // neu (await load()), das reicht. SSE-Variante kann eine spaetere
      // Etappe sein wenn Multi-User-Concurrency wichtig wird.
      await logEvent({
        tenantId: req.tenantId,
        actorType: "user",
        actorId: s.user.id,
        action: "file.bulk",
        targetType: "gallery",
        targetId: gallery.id,
        payload: {
          op: "move_to_section",
          sectionId: body.sectionId ?? null,
          count: result.count,
        },
        ipAddress: req.ip,
      });
      return { affected: result.count };
    }

    // hide / show: "hidden" takes the place of the file's status.
    //  - hide: not while the upload is still running (completing it needs
    //    the status "uploading"), and a failed file is not shown anyway.
    //    A file that is still being processed can be hidden; the worker
    //    keeps the status.
    //  - show: only what was hidden. If processing failed meanwhile (an
    //    error and no rendition), the file goes back to "failed", so
    //    customers do not get a file that was refused.
    const from = body.action === "hide" ? ["processing", "ready", "hidden"] : ["hidden"];
    const statusAfter = (f: (typeof files)[number]) =>
      body.action === "hide"
        ? ("hidden" as const)
        : f.errorMessage && f.renditions.length === 0
        ? ("failed" as const)
        : ("ready" as const);
    const targets = files.filter((f) => from.includes(f.status));
    const result = { count: 0 };
    for (const status of new Set(targets.map(statusAfter))) {
      const group = targets.filter((f) => statusAfter(f) === status);
      const { count } = await prisma.file.updateMany({
        where: {
          id: { in: group.map((f) => f.id) },
          galleryId: gallery.id,
          status: { in: from },
        },
        data: { status },
      });
      result.count += count;
      for (const f of group) {
        publish(gallery.id, { type: "file.status", fileId: f.id, status });
      }
    }
    // hide entfernt die Files aus dem Customer-View und damit aus
    // künftigen ZIPs; show fügt sie wieder rein. Beide Richtungen
    // brauchen Cache-Invalidierung.
    const zipGalleries = await galleriesShowingFiles(
      gallery.id,
      files.map((f) => f.id)
    );
    await invalidateZipCacheForGallery(zipGalleries, {
      log: app.log,
      reason: `bulk_${body.action}_${result.count}`,
    });
    await logEvent({
      tenantId: req.tenantId,
      actorType: "user",
      actorId: s.user.id,
      action: "file.bulk",
      targetType: "gallery",
      targetId: gallery.id,
      payload: { op: body.action, count: result.count },
      ipAddress: req.ip,
    });
    return { affected: result.count };
  });

  // -------------------------------------------------------------------------
  // PUT /files/reorder
  // -------------------------------------------------------------------------
  // Setzt die Sortierreihenfolge der Files in EINER Galerie. Der Aufrufer
  // schickt ein Array von { id, sortIndex } — wir validieren, dass alle IDs
  // tatsächlich zur Galerie gehören (sonst könnte man Files aus fremden
  // Galerien umordnen), und schreiben dann jeden sortIndex einzeln. Bei
  // bis zu ~1000 Files pro Galerie ist das günstig genug, dass wir uns
  // keinen Bulk-Update-Hack mit CASE-WHEN basteln müssen.
  app.put<{
    Body: {
      galleryId: string;
      order: { id: string; sortIndex: number }[];
    };
  }>("/files/reorder", async (req, reply) => {
    const s = req.requireAuth();
    const body = req.body;

    if (
      !body ||
      typeof body.galleryId !== "string" ||
      !Array.isArray(body.order) ||
      body.order.length === 0 ||
      body.order.length > 5000
    ) {
      return reply.status(400).send({ error: "bad_request" });
    }
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    for (const item of body.order) {
      if (
        !item ||
        typeof item.id !== "string" ||
        !uuidRe.test(item.id) ||
        typeof item.sortIndex !== "number" ||
        !Number.isFinite(item.sortIndex) ||
        item.sortIndex < 0 ||
        item.sortIndex > 1_000_000
      ) {
        return reply.status(400).send({ error: "bad_order_entry" });
      }
    }

    // Ownership-Check über die Galerie
    const gallery = await prisma.gallery.findFirst({
      where: {
        id: body.galleryId,
        tenantId: req.tenantId,
        ...galleryAccessWhere(s),
      },
      select: { id: true, kind: true },
    });
    if (!gallery) {
      return reply.status(404).send({ error: "not_found" });
    }

    // Sammelgalerie (#104): Reihenfolge der Verknüpfungen, nicht der Dateien
    // (die gehören einer anderen Galerie).
    if (gallery.kind === "collection") {
      const ids = body.order.map((o) => o.id);
      const linked = await prisma.galleryFileLink.count({
        where: { galleryId: gallery.id, fileId: { in: ids } },
      });
      if (linked !== new Set(ids).size) {
        return reply.status(400).send({ error: "unknown_file_id" });
      }
      await prisma.$transaction(
        body.order.map((item) =>
          prisma.galleryFileLink.update({
            where: { galleryId_fileId: { galleryId: gallery.id, fileId: item.id } },
            data: { sortIndex: item.sortIndex },
          })
        )
      );
      return { affected: body.order.length };
    }

    // Sicherstellen, dass alle IDs tatsächlich Files dieser Galerie sind.
    // Falls jemand IDs einer fremden Galerie reinmogeln würde, finden wir sie
    // hier NICHT und brechen ab — sauberer als stille No-ops.
    const ids = body.order.map((o) => o.id);
    const owned = await prisma.file.findMany({
      where: { id: { in: ids }, galleryId: gallery.id },
      select: { id: true },
    });
    if (owned.length !== ids.length) {
      return reply.status(400).send({ error: "unknown_file_id" });
    }

    // Updates parallel — Prisma's $transaction sorgt für Atomarität
    await prisma.$transaction(
      body.order.map((item) =>
        prisma.file.update({
          where: { id: item.id },
          data: { sortIndex: item.sortIndex },
        })
      )
    );
    return { affected: body.order.length };
  });

  // -------------------------------------------------------------------------
  // PUT /files/sort
  // -------------------------------------------------------------------------
  // Sortiert eine ganze Galerie EINMALIG nach Dateiname oder Aufnahmedatum
  // und schreibt das Ergebnis als sortIndex (#71). Danach ist es wieder
  // eine ganz normale manuelle Reihenfolge, die per Drag weiter angepasst
  // werden kann. Läuft serverseitig statt über /files/reorder, damit auch
  // Galerien jenseits des 5000er-Limits dort funktionieren.
  app.put<{
    Body: { galleryId: string; by: string };
  }>("/files/sort", async (req, reply) => {
    const s = req.requireAuth();
    const body = req.body;
    if (
      !body ||
      typeof body.galleryId !== "string" ||
      !(FILE_SORT_KEYS as readonly string[]).includes(body.by)
    ) {
      return reply.status(400).send({ error: "bad_request" });
    }
    const by = body.by as FileSortKey;

    const gallery = await prisma.gallery.findFirst({
      where: {
        id: body.galleryId,
        tenantId: req.tenantId,
        ...galleryAccessWhere(s),
      },
      select: { id: true, kind: true },
    });
    if (!gallery) {
      return reply.status(404).send({ error: "not_found" });
    }

    // Sammelgalerie (#104): sortiert werden die Verknüpfungen.
    if (gallery.kind === "collection") {
      const links = await prisma.galleryFileLink.findMany({
        where: { galleryId: gallery.id },
        orderBy: [{ sortIndex: "asc" }, { createdAt: "asc" }],
        select: {
          sortIndex: true,
          file: { select: { id: true, originalFilename: true, takenAt: true } },
        },
      });
      const sortedLinks = sortFilesBy(
        links.map((l) => ({ ...l.file, sortIndex: l.sortIndex })),
        by
      );
      const changed = sortedLinks
        .map((f, i) => ({ id: f.id, from: f.sortIndex, to: i }))
        .filter((u) => u.from !== u.to);
      if (changed.length > 0) {
        await prisma.$transaction(
          changed.map((u) =>
            prisma.galleryFileLink.update({
              where: { galleryId_fileId: { galleryId: gallery.id, fileId: u.id } },
              data: { sortIndex: u.to },
            })
          )
        );
      }
      return { affected: changed.length };
    }

    const files = await prisma.file.findMany({
      where: { galleryId: gallery.id },
      orderBy: FILE_ORDER_BY,
      select: {
        id: true,
        originalFilename: true,
        takenAt: true,
        sortIndex: true,
      },
    });
    const sorted = sortFilesBy(files, by);

    // Nur geänderte Zeilen schreiben.
    const updates = sorted
      .map((f, i) => ({ id: f.id, from: f.sortIndex, to: i }))
      .filter((u) => u.from !== u.to);
    if (updates.length > 0) {
      await prisma.$transaction(
        updates.map((u) =>
          prisma.file.update({
            where: { id: u.id },
            data: { sortIndex: u.to },
          })
        )
      );
    }
    return { affected: updates.length };
  });
}
