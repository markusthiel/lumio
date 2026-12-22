/**
 * Lumio API — Sammelgalerien (#104): Dateien verknüpfen und lösen.
 *
 *   POST /galleries/:id/links          { fileIds }  — Dateien hinzufügen (hinten anhängen)
 *   POST /galleries/:id/links/remove   { fileIds }  — Verknüpfungen lösen
 *
 * Eine Sammelgalerie (Gallery.kind = "collection") hat keine eigenen Dateien,
 * sie verweist auf Dateien anderer Galerien. Lösen entfernt nur den Verweis,
 * die Datei bleibt in ihrer Galerie. Reihenfolge: /files/reorder und
 * /files/sort verstehen Sammelgalerien.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

import { prisma } from "../db.js";
import { galleryAccessWhere } from "../lib/gallery-access.js";
import { logEvent } from "../services/audit.js";
import { enqueue, Queues } from "../services/queue.js";
import { invalidateZipCacheForGallery } from "../services/zip-cache.js";

const MAX_FILES = 10_000;

const bodySchema = z.object({
  fileIds: z.array(z.string().uuid()).min(1).max(MAX_FILES),
});

async function findCollection(req: FastifyRequest, id: string) {
  const s = req.requireAuth();
  return prisma.gallery.findFirst({
    where: { id, tenantId: req.tenantId, kind: "collection", ...galleryAccessWhere(s) },
    select: { id: true, watermarkEnabled: true },
  });
}

export async function registerCollectionLinkRoutes(app: FastifyInstance) {
  app.post<{ Params: { id: string } }>("/galleries/:id/links", async (req, reply) => {
    const s = req.requireAuth();
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: "bad_request" });
    const gallery = await findCollection(req, req.params.id);
    if (!gallery) return reply.status(404).send({ error: "not_found" });

    // Nur Dateien aus Galerien, die der Nutzer sehen darf. Sammelgalerien
    // haben keine eigenen Dateien, also kommen alle aus Standard-Galerien.
    const wanted = [...new Set(parsed.data.fileIds)];
    const files = await prisma.file.findMany({
      where: {
        id: { in: wanted },
        status: { in: ["processing", "ready"] },
        gallery: { tenantId: req.tenantId, ...galleryAccessWhere(s) },
      },
      select: { id: true, galleryId: true },
    });
    const byId = new Map(files.map((f) => [f.id, f]));
    // Reihenfolge der Anfrage beibehalten (= Reihenfolge in „Alle Dateien“).
    const ordered = wanted.filter((id) => byId.has(id));
    if (ordered.length === 0) return { added: 0, skipped: wanted.length };

    const last = await prisma.galleryFileLink.aggregate({
      where: { galleryId: gallery.id },
      _max: { sortIndex: true },
    });
    const start = (last._max.sortIndex ?? -1) + 1;
    const res = await prisma.galleryFileLink.createMany({
      data: ordered.map((fileId, i) => ({ galleryId: gallery.id, fileId, sortIndex: start + i })),
      skipDuplicates: true,
    });
    if (res.count > 0) {
      await invalidateZipCacheForGallery(gallery.id, { log: app.log, reason: "files_linked" });
    }

    // Wasserzeichen ist eine Rendition pro Datei. Fehlt sie, nachziehen –
    // gespeichert unter der Quellgalerie, der die Datei gehört.
    if (gallery.watermarkEnabled) {
      const missing = await prisma.file.findMany({
        where: {
          id: { in: ordered },
          status: "ready",
          renditions: { none: { kind: "watermarked" } },
        },
        select: { id: true, galleryId: true },
      });
      for (const f of missing) {
        await enqueue(Queues.FILE_PROCESSING, {
          type: "process_watermark",
          fileId: f.id,
          tenantId: req.tenantId,
          galleryId: f.galleryId,
        }).catch(() => {});
      }
    }

    await logEvent({
      tenantId: req.tenantId,
      actorType: "user",
      actorId: s.user.id,
      action: "gallery.files_linked",
      targetType: "gallery",
      targetId: gallery.id,
      ipAddress: req.ip,
      payload: { added: res.count, requested: wanted.length },
    });
    return { added: res.count, skipped: wanted.length - res.count };
  });

  app.post<{ Params: { id: string } }>("/galleries/:id/links/remove", async (req, reply) => {
    const s = req.requireAuth();
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: "bad_request" });
    const gallery = await findCollection(req, req.params.id);
    if (!gallery) return reply.status(404).send({ error: "not_found" });

    const res = await prisma.galleryFileLink.deleteMany({
      where: { galleryId: gallery.id, fileId: { in: parsed.data.fileIds } },
    });
    if (res.count > 0) {
      await invalidateZipCacheForGallery(gallery.id, { log: app.log, reason: "files_unlinked" });
    }
    await logEvent({
      tenantId: req.tenantId,
      actorType: "user",
      actorId: s.user.id,
      action: "gallery.files_unlinked",
      targetType: "gallery",
      targetId: gallery.id,
      ipAddress: req.ip,
      payload: { removed: res.count },
    });
    return { removed: res.count };
  });
}
