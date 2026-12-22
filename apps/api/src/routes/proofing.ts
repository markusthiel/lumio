/**
 * Lumio API — Proofing Routes (Kunden-seitig)
 *
 * Wird mit gültigem Visitor-Cookie aufgerufen.
 *
 *   PUT    /g/:slug/files/:fileId/selection   — color/rating/like setzen (upsert)
 *   DELETE /g/:slug/files/:fileId/selection   — Auswahl zurücknehmen
 *   POST   /g/:slug/files/:fileId/comments    — neuer Kommentar
 *   GET    /g/:slug/files/:fileId/comments    — Kommentare lesen
 *
 * Studio-seitig:
 *   GET    /galleries/:id/proofing/summary    — Übersicht: pro File die
 *                                                Auswahl aller Access-Teams
 */
import type { Prisma } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { ANNOTATION_LIMITS, annotationSchema } from "../lib/annotation.js";
import { galleryFileWhere, visitorFileWhere } from "../lib/gallery-files.js";
import { prisma } from "../db.js";
import { loadVisitor } from "./galleries.js";
import { notifyNewComment, notifySelectionFinished } from "../services/notifier.js";
import { logEvent } from "../services/audit.js";
import { checkSelectionLimit } from "../services/selectionLimit.js";
import { publishEvent } from "../services/webhooks.js";
import { publish as publishRealtime } from "../services/events.js";
import { rateLimitError } from "../lib/public-error.js";
import { galleryAccessWhere } from "../lib/gallery-access.js";
import { visitorCommentWhere } from "../lib/visitor-comments.js";

const selectionSchema = z.object({
  color: z.enum(["red", "yellow", "green"]).nullable().optional(),
  rating: z.number().int().min(0).max(5).nullable().optional(),
  liked: z.boolean().optional(),
  status: z.enum(["pick", "reject", "maybe"]).nullable().optional(),
});

const tooMany = rateLimitError(
  "too_many_requests",
  "Zu viele Anfragen. Bitte versuche es in ein paar Minuten noch einmal."
);

/**
 * Per client address, in the memory of one API node. A comment sends an event
 * to the studio and its webhooks, and so does submitting and reopening a
 * selection. For these routes it takes the place of the general limit, which
 * is far higher.
 */
export const PROOFING_RATE_LIMITS = {
  /** Faster than anybody types or draws, also for a few people at once. */
  comment: { max: 30, timeWindow: "1 minute", errorResponseBuilder: tooMany },
  /** Submitting and reopening a selection: rare, deliberate clicks. */
  submit: { max: 10, timeWindow: "10 minutes", errorResponseBuilder: tooMany },
} as const;

const commentSchema = z
  .object({
    body: z.string().max(5000),
    parentId: z.string().uuid().optional(),
    annotation: annotationSchema.nullish(),
    authorLabel: z.string().min(1).max(100).optional(),
  })
  // Mindestens eins von body oder annotation muss substantiell sein.
  // Das deckt drei Use-Cases ab:
  //   - reiner Text-Kommentar (body gesetzt, annotation leer)
  //   - reine Annotation ohne Text (body leer/whitespace, annotation gesetzt)
  //   - kombiniert (beides gesetzt)
  // Komplett leere Comments lehnen wir ab — sonst kann der Frontend-
  // Auto-Save bei jedem Bild-Wechsel einen Empty-Comment posten.
  .refine(
    (data) =>
      data.body.trim().length > 0 || !!data.annotation?.strokes.length,
    {
      message: "body or annotation required",
    }
  );

// A reply must hang under a comment on the same file in the same gallery.
// Without this check a parentId could point into another file or another
// gallery (and tenant), and an unknown id would fail on the foreign key.
// Visitor replies pass the visitor's visibility rule as `where`, so the
// parent must also be a comment that visitor can read.
async function parentInScope(
  parentId: string | undefined,
  where: Prisma.CommentWhereInput
): Promise<boolean> {
  if (!parentId) return true;
  const parent = await prisma.comment.findFirst({
    where: { id: parentId, ...where },
    select: { id: true },
  });
  return !!parent;
}

export async function registerProofingRoutes(app: FastifyInstance) {
  // -------------------------------------------------------------------------
  // PUT /g/:slug/files/:fileId/selection
  // -------------------------------------------------------------------------
  app.put<{ Params: { slug: string; fileId: string } }>(
    "/g/:slug/files/:fileId/selection",
    async (req, reply) => {
      const visitor = await loadVisitor(req);
      if (!visitor) {
        return reply.status(401).send({ error: "unlock_required" });
      }
      // Selection nur mit gültigem Access-Token (zur Zuordnung "wer hat
      // was ausgewählt"). Anonyme Visitor können nur ansehen.
      if (!visitor.accessId) {
        return reply
          .status(403)
          .send({ error: "access_token_required" });
      }

      // Access-Permissions prüfen — Label brauchen wir gleich für das
      // realtime-Event, damit das Studio sieht "Brautpaar hat geliked".
      const access = await prisma.galleryAccess.findFirst({
        where: { id: visitor.accessId, galleryId: visitor.galleryId },
        select: { canSelect: true, label: true, finalizedAt: true },
      });
      if (!access || !access.canSelect) {
        return reply.status(403).send({ error: "not_allowed" });
      }
      // Abgegebene Auswahl ist gesperrt. Ändern nur nach „Auswahl
      // ändern" (POST /g/:slug/selection/reopen) oder Studio-Freigabe.
      if (access.finalizedAt) {
        return reply.status(409).send({ error: "selection_finalized" });
      }

      // File muss zur Galerie gehören und für den Besucher sichtbar sein
      const file = await prisma.file.findFirst({
        where: visitorFileWhere(visitor.galleryId, req.params.fileId),
        select: { id: true },
      });
      if (!file) return reply.status(404).send({ error: "not_found" });

      const body = selectionSchema.parse(req.body);

      // Selection-Limit prüfen (nur bei Pick-Status oder Like-Setzen)
      const willPick = body.status === "pick" || body.liked === true;
      if (willPick) {
        const gallery = await prisma.gallery.findUnique({
          where: { id: visitor.galleryId },
          select: { selectionLimit: true },
        });
        const currentOtherPicks = await prisma.selection.count({
          where: {
            accessId: visitor.accessId,
            OR: [{ status: "pick" }, { liked: true }],
            NOT: { fileId: file.id }, // den eigenen ausschließen
          },
        });
        const decision = checkSelectionLimit({
          willPick: true,
          limit: gallery?.selectionLimit ?? null,
          currentOtherPicks,
        });
        if (!decision.allowed) {
          return reply.status(409).send({
            error: "selection_limit_reached",
            limit: decision.limit,
          });
        }
      }

      const selection = await prisma.selection.upsert({
        where: {
          fileId_accessId: {
            fileId: file.id,
            accessId: visitor.accessId,
          },
        },
        update: {
          ...(body.color !== undefined ? { color: body.color } : {}),
          ...(body.rating !== undefined ? { rating: body.rating } : {}),
          ...(body.liked !== undefined ? { liked: body.liked } : {}),
          ...(body.status !== undefined ? { status: body.status } : {}),
        },
        create: {
          fileId: file.id,
          accessId: visitor.accessId,
          color: body.color ?? null,
          rating: body.rating ?? null,
          liked: body.liked ?? false,
          status: body.status ?? null,
        },
      });

      // Realtime-Notify ans Studio. Wir senden den vollständigen neuen
      // Stand, nicht nur die Diff — das Studio kann dann simpel sein
      // mySelections[fileId]-Mapping überschreiben, ohne den vorherigen
      // Wert kennen zu müssen. Fire-and-forget; ein down WebSocket-Pfad
      // darf die HTTP-Antwort nicht verzögern.
      publishRealtime(visitor.galleryId, {
        type: "selection.changed",
        fileId: file.id,
        accessId: visitor.accessId,
        accessLabel: access.label,
        color: selection.color,
        rating: selection.rating,
        liked: selection.liked,
        status: selection.status,
      });

      return { selection };
    }
  );

  // -------------------------------------------------------------------------
  // DELETE /g/:slug/files/:fileId/selection
  // -------------------------------------------------------------------------
  app.delete<{ Params: { slug: string; fileId: string } }>(
    "/g/:slug/files/:fileId/selection",
    async (req, reply) => {
      const visitor = await loadVisitor(req);
      if (!visitor || !visitor.accessId) {
        return reply.status(401).send({ error: "unlock_required" });
      }
      const lockCheck = await prisma.galleryAccess.findFirst({
        where: { id: visitor.accessId, galleryId: visitor.galleryId },
        select: { finalizedAt: true },
      });
      if (lockCheck?.finalizedAt) {
        return reply.status(409).send({ error: "selection_finalized" });
      }
      await prisma.selection.deleteMany({
        where: {
          fileId: req.params.fileId,
          accessId: visitor.accessId,
        },
      });

      // Realtime: Selection ist effektiv leer. Wir laden das Label nicht
      // nochmal — beim DELETE-Pfad ist das eher selten und das Studio kann
      // ohne accessLabel umgehen (zeigt dann generisch "Kunde").
      publishRealtime(visitor.galleryId, {
        type: "selection.changed",
        fileId: req.params.fileId,
        accessId: visitor.accessId,
        accessLabel: null,
        color: null,
        rating: null,
        liked: false,
        status: null,
      });

      return reply.status(204).send();
    }
  );

  // -------------------------------------------------------------------------
  // POST /g/:slug/files/:fileId/comments
  // -------------------------------------------------------------------------
  app.post<{ Params: { slug: string; fileId: string } }>(
    "/g/:slug/files/:fileId/comments",
    {
      bodyLimit: ANNOTATION_LIMITS.bodyBytes,
      config: { rateLimit: PROOFING_RATE_LIMITS.comment },
    },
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

      const access = await prisma.galleryAccess.findFirst({
        where: { id: visitor.accessId, galleryId: visitor.galleryId },
        select: { canComment: true, label: true, canSeeOthers: true },
      });
      if (!access || !access.canComment) {
        return reply.status(403).send({ error: "not_allowed" });
      }

      const gallery = await prisma.gallery.findUnique({
        where: { id: visitor.galleryId },
        select: { commentsEnabled: true },
      });
      if (!gallery?.commentsEnabled) {
        return reply.status(403).send({ error: "comments_disabled" });
      }

      const file = await prisma.file.findFirst({
        where: visitorFileWhere(visitor.galleryId, req.params.fileId),
        select: { id: true },
      });
      if (!file) return reply.status(404).send({ error: "not_found" });

      const body = commentSchema.parse(req.body);
      // A visitor may only reply to a comment they can see. An invisible
      // parent gets the same answer as a foreign or unknown one, so the
      // route does not reveal whether the id exists.
      const visibleToVisitor = visitorCommentWhere(
        {
          galleryId: visitor.galleryId,
          accessId: visitor.accessId,
          canSeeOthers: access.canSeeOthers,
        },
        file.id
      );
      if (!(await parentInScope(body.parentId, visibleToVisitor))) {
        return reply.status(400).send({ error: "invalid_parent" });
      }

      const comment = await prisma.comment.create({
        data: {
          fileId: file.id,
          galleryId: visitor.galleryId,
          accessId: visitor.accessId,
          // The studio named this link. A name from the request could claim
          // to be the studio.
          authorLabel: access.label,
          authorIsStudio: false,
          body: body.body,
          annotation: body.annotation ?? undefined,
          parentId: body.parentId ?? null,
        },
      });

      // Studio per Mail benachrichtigen (fire-and-forget)
      void notifyNewComment({
        galleryId: visitor.galleryId,
        accessId: visitor.accessId,
        authorLabel: comment.authorLabel,
        body: comment.body,
        fileId: file.id,
        annotation: comment.annotation,
        commentId: comment.id,
      });

      // Realtime ans Studio (WS)
      publishRealtime(visitor.galleryId, {
        type: "comment.posted",
        fileId: file.id,
        commentId: comment.id,
        authorLabel: comment.authorLabel,
        body: comment.body,
      });

      // Webhook-Event. tenantId müssen wir uns hier nochmal holen — bei
      // selection.finalized weiter unten machen wir das gleich. Die
      // 1-Query-Strafe ist akzeptabel, weil Kommentare seltener sind als
      // Selection-Edits.
      const galleryForWh = await prisma.gallery.findUnique({
        where: { id: visitor.galleryId },
        select: { tenantId: true, slug: true },
      });
      if (galleryForWh) {
        await publishEvent({
          tenantId: galleryForWh.tenantId,
          eventType: "comment.posted",
          payload: {
            galleryId: visitor.galleryId,
            gallerySlug: galleryForWh.slug,
            fileId: file.id,
            commentId: comment.id,
            authorLabel: comment.authorLabel,
            body: comment.body,
          },
        });
      }

      return reply.status(201).send({ comment });
    }
  );

  // -------------------------------------------------------------------------
  // GET /g/:slug/files/:fileId/comments
  // -------------------------------------------------------------------------
  app.get<{ Params: { slug: string; fileId: string } }>(
    "/g/:slug/files/:fileId/comments",
    async (req, reply) => {
      const visitor = await loadVisitor(req);
      if (!visitor) {
        return reply.status(401).send({ error: "unlock_required" });
      }

      // Comments switched off: deliver nothing, not even studio comments.
      // The studio may keep annotating internally in that state (see the
      // studio POST below), so this is what keeps those notes private.
      const gallery = await prisma.gallery.findUnique({
        where: { id: visitor.galleryId },
        select: { commentsEnabled: true },
      });
      if (!gallery?.commentsEnabled) {
        return { comments: [] };
      }

      // Welche Kommentare darf der Visitor sehen?
      //   - Studio-Kommentare immer
      //   - Eigene Kommentare immer
      //   - Andere Visitor-Kommentare nur wenn access.canSeeOthers
      let canSeeOthers = false;
      if (visitor.accessId) {
        const access = await prisma.galleryAccess.findUnique({
          where: { id: visitor.accessId },
          select: { canSeeOthers: true },
        });
        canSeeOthers = !!access?.canSeeOthers;
      }

      const comments = await prisma.comment.findMany({
        where: visitorCommentWhere(
          {
            galleryId: visitor.galleryId,
            accessId: visitor.accessId,
            canSeeOthers,
          },
          req.params.fileId
        ),
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          authorLabel: true,
          authorIsStudio: true,
          body: true,
          annotation: true,
          parentId: true,
          createdAt: true,
        },
      });

      return { comments };
    }
  );

  // -------------------------------------------------------------------------
  // POST /galleries/:id/files/:fileId/comments (Studio-seitig)
  // -------------------------------------------------------------------------
  // Studio kann auf File-Ebene Kommentare hinterlegen — typisch
  // Antworten an den Kunden ("Verstanden, kommt im Druck weg") oder
  // gestrichelt-gezeichnete Annotation-Overlays als visuelles
  // Feedback ("dieser Bereich wird retuschiert").
  //
  // Auth: Studio-Session (req.requireAuth), Galerie muss dem User
  // gehören. accessId bleibt null weil das Studio kein Visitor ist.
  // authorIsStudio=true setzt das Schema selbst.
  app.post<{ Params: { id: string; fileId: string } }>(
    "/galleries/:id/files/:fileId/comments",
    { bodyLimit: ANNOTATION_LIMITS.bodyBytes },
    async (req, reply) => {
      const s = req.requireAuth();
      const gallery = await prisma.gallery.findFirst({
        where: {
          id: req.params.id,
          tenantId: req.tenantId,
          ...galleryAccessWhere(s),
        },
        select: { id: true, commentsEnabled: true },
      });
      if (!gallery) return reply.status(404).send({ error: "not_found" });
      // Anders als beim Customer-Endpoint prüfen wir
      // commentsEnabled hier NICHT — das Studio darf auch dann
      // intern annotieren wenn der Customer-View die Kommentare
      // ausgeblendet hat (z.B. um vorab zu sortieren, ohne dass der
      // Kunde das sieht). Die Sichtbarkeit für Customer wird beim
      // Lese-Endpoint geregelt; wenn commentsEnabled=false, kriegt
      // der Customer die Studio-Annotationen einfach nicht ausgeliefert.

      const file = await prisma.file.findFirst({
        where: galleryFileWhere(gallery.id, req.params.fileId),
        select: { id: true },
      });
      if (!file) return reply.status(404).send({ error: "not_found" });

      const body = commentSchema.parse(req.body);
      if (
        !(await parentInScope(body.parentId, {
          galleryId: gallery.id,
          fileId: file.id,
        }))
      ) {
        return reply.status(400).send({ error: "invalid_parent" });
      }

      const comment = await prisma.comment.create({
        data: {
          fileId: file.id,
          galleryId: gallery.id,
          accessId: null,
          // Studio-Label: User-Name + " (Studio)" — sonst sieht der
          // Customer einen anonymen Avatar. Wir nehmen den
          // ersten User-Display-Namen aus seiner Session.
          authorLabel: body.authorLabel ?? `${s.user.name} (Studio)`,
          authorIsStudio: true,
          body: body.body,
          annotation: body.annotation ?? undefined,
          parentId: body.parentId ?? null,
        },
      });

      return reply.status(201).send({ comment });
    }
  );

  // -------------------------------------------------------------------------
  // GET /galleries/:id/files/:fileId/comments (Studio-seitig)
  // -------------------------------------------------------------------------
  // Studio sieht IMMER alle Comments inkl. aller Customer-Annotationen
  // unabhängig von access.canSeeOthers (das ist eine Customer-Setting).
  app.get<{ Params: { id: string; fileId: string } }>(
    "/galleries/:id/files/:fileId/comments",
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

      const file = await prisma.file.findFirst({
        where: galleryFileWhere(gallery.id, req.params.fileId),
        select: { id: true },
      });
      if (!file) return reply.status(404).send({ error: "not_found" });

      const comments = await prisma.comment.findMany({
        where: { fileId: file.id, galleryId: gallery.id },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          authorLabel: true,
          authorIsStudio: true,
          body: true,
          annotation: true,
          parentId: true,
          createdAt: true,
        },
      });

      return { comments };
    }
  );

  // -------------------------------------------------------------------------
  // POST /g/:slug/finalize — Kunde schließt seine Auswahl ab
  // -------------------------------------------------------------------------
  // Sets finalizedAt on the access record and mails the studio. A
  // submitted selection is locked, so submitting it again is refused
  // (409) instead of re-sending the mail and moving the date.
  app.post<{ Params: { slug: string } }>(
    "/g/:slug/finalize",
    { config: { rateLimit: PROOFING_RATE_LIMITS.submit } },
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

      const access = await prisma.galleryAccess.findFirst({
        where: { id: visitor.accessId, galleryId: visitor.galleryId },
        select: { id: true, label: true, canSelect: true, finalizedAt: true },
      });
      if (!access) return reply.status(404).send({ error: "not_found" });
      if (!access.canSelect) {
        return reply.status(403).send({ error: "not_allowed" });
      }
      if (access.finalizedAt) {
        return reply.status(409).send({ error: "selection_finalized" });
      }

      // Anzahl Picks/Likes prüfen — leerer Abschluss ist nicht sinnvoll
      const count = await prisma.selection.count({
        where: {
          accessId: access.id,
          OR: [{ liked: true }, { status: "pick" }],
        },
      });
      if (count === 0) {
        return reply
          .status(400)
          .send({ error: "empty_selection", message: "Keine Auswahl getroffen." });
      }

      // Conditional on finalizedAt still being null: of two concurrent
      // submits (double click, retry) only one wins and notifies.
      const finalizedAt = new Date();
      const { count: claimed } = await prisma.galleryAccess.updateMany({
        where: { id: access.id, finalizedAt: null },
        data: { finalizedAt },
      });
      if (claimed === 0) {
        return reply.status(409).send({ error: "selection_finalized" });
      }

      // Mail ans Studio (fire-and-forget)
      void notifySelectionFinished({
        galleryId: visitor.galleryId,
        accessId: access.id,
      });

      // Audit-Log — wir brauchen die tenantId der Galerie. Die Selection
      // ist eine Kunden-Aktion, also actorType="access".
      const galleryRow = await prisma.gallery.findUnique({
        where: { id: visitor.galleryId },
        select: { tenantId: true },
      });
      if (galleryRow) {
        await logEvent({
          tenantId: galleryRow.tenantId,
          actorType: "access",
          actorId: access.id,
          action: "selection.finalize",
          targetType: "gallery",
          targetId: visitor.galleryId,
          payload: { count },
          ipAddress: req.ip,
        });
        await publishEvent({
          tenantId: galleryRow.tenantId,
          eventType: "selection.finalized",
          payload: {
            galleryId: visitor.galleryId,
            accessId: access.id,
            accessLabel: access.label,
            count,
          },
        });

        // Realtime: Studio bekommt einen visuellen "Done"-Marker, ohne
        // dass es auf den Mail-Empfang oder einen Refresh angewiesen ist.
        publishRealtime(visitor.galleryId, {
          type: "selection.finalized",
          accessId: access.id,
          accessLabel: access.label,
          count,
        });
      }

      return { ok: true, count, finalizedAt };
    }
  );

  // -------------------------------------------------------------------------
  // POST /g/:slug/selection/reopen — Kunde öffnet seine abgegebene
  // Auswahl wieder („Auswahl ändern"). Nur wenn das Studio das für die
  // Galerie erlaubt (selectionReopenAllowed). Danach muss er erneut
  // abgeben; das Studio bekommt dann wieder eine Mail.
  // -------------------------------------------------------------------------
  app.post<{ Params: { slug: string } }>(
    "/g/:slug/selection/reopen",
    { config: { rateLimit: PROOFING_RATE_LIMITS.submit } },
    async (req, reply) => {
      const visitor = await loadVisitor(req);
      if (!visitor) {
        return reply.status(401).send({ error: "unlock_required" });
      }
      if (!visitor.accessId) {
        return reply.status(403).send({ error: "access_token_required" });
      }
      const gallery = await prisma.gallery.findUnique({
        where: { id: visitor.galleryId },
        select: { tenantId: true, selectionReopenAllowed: true },
      });
      if (!gallery?.selectionReopenAllowed) {
        return reply.status(403).send({ error: "selection_final" });
      }
      const access = await prisma.galleryAccess.findFirst({
        where: { id: visitor.accessId, galleryId: visitor.galleryId },
        select: { id: true, label: true, canSelect: true, finalizedAt: true },
      });
      if (!access || !access.canSelect) {
        return reply.status(403).send({ error: "not_allowed" });
      }
      if (access.finalizedAt) {
        await prisma.galleryAccess.update({
          where: { id: access.id },
          data: { finalizedAt: null },
        });
        await logEvent({
          tenantId: gallery.tenantId,
          actorType: "access",
          actorId: access.id,
          action: "selection.reopen",
          targetType: "gallery",
          targetId: visitor.galleryId,
          ipAddress: req.ip,
        });
        publishRealtime(visitor.galleryId, {
          type: "selection.reopened",
          accessId: access.id,
          accessLabel: access.label,
        });
      }
      return { ok: true, finalizedAt: null };
    }
  );

  // -------------------------------------------------------------------------
  // GET /galleries/:id/proofing/summary (Studio-seitig)
  // -------------------------------------------------------------------------
  app.get<{ Params: { id: string } }>(
    "/galleries/:id/proofing/summary",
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

      // Pro File: alle Selektionen aggregieren
      const selections = await prisma.selection.findMany({
        // Über den Freigabe-Link der Galerie – nicht über die Datei, sonst
        // käme Feedback aus Sammelgalerien mit (#104).
        where: { access: { galleryId: gallery.id } },
        select: {
          fileId: true,
          color: true,
          rating: true,
          liked: true,
          status: true,
          access: { select: { id: true, label: true } },
        },
      });

      // Comment-Counts pro File (klein gehalten — Details lassen sich
      // dann pro File über den Comments-Endpoint laden)
      const commentCounts = await prisma.comment.groupBy({
        by: ["fileId"],
        where: { galleryId: gallery.id },
        _count: { _all: true },
      });
      const commentMap = Object.fromEntries(
        commentCounts.map((c) => [c.fileId, c._count._all])
      );

      // Gruppieren pro File
      const byFile: Record<
        string,
        {
          selections: Array<{
            accessId: string;
            accessLabel: string;
            color: string | null;
            rating: number | null;
            liked: boolean;
            status: string | null;
          }>;
          commentCount: number;
        }
      > = {};

      for (const sel of selections) {
        if (!byFile[sel.fileId]) {
          byFile[sel.fileId] = { selections: [], commentCount: 0 };
        }
        byFile[sel.fileId].selections.push({
          accessId: sel.access.id,
          accessLabel: sel.access.label,
          color: sel.color,
          rating: sel.rating,
          liked: sel.liked,
          status: sel.status,
        });
      }

      for (const fileId of Object.keys(commentMap)) {
        if (!byFile[fileId]) byFile[fileId] = { selections: [], commentCount: 0 };
        byFile[fileId].commentCount = commentMap[fileId];
      }

      return { byFile };
    }
  );
}
