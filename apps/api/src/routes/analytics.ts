/**
 * Lumio API — Analytics-Routes (Advanced Analytics)
 *
 * Feature-Flag-gated: 'advanced_analytics' muss aktiv sein. Wenn nicht:
 * alle Routes liefern 404 (komplett unsichtbar).
 *
 * Basic-Stats pro Galerie gibt's separat unter /galleries/:id/stats —
 * das laeuft fuer alle Tenants. Was hier in /analytics passiert ist die
 * Tenant-Level-Aggregation und Engagement-Funnel-Analyse — die teurere
 * Sicht, die nur Pro-Plaene haben.
 *
 * Endpoints:
 *   GET /analytics/overview
 *     Tenant-Dashboard: Total-Counts ueber alle Galerien + Trends
 *
 *   GET /analytics/galleries/:id/funnel
 *     Engagement-Funnel fuer eine Galerie: Visits → Engaged → Converted
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { Prisma } from "@prisma/client";

import { prisma } from "../db.js";
import { galleryAccessWhere } from "../lib/gallery-access.js";
import { isFeatureEnabled } from "../services/feature-flags.js";
import type { SessionContext } from "../services/auth.js";

const DAYS_DEFAULT = 30;
const DAYS_MAX = 365;

/**
 * Gallery ids `s` may access within the tenant, or null when the access
 * model puts no restriction on `s` (studio owner: galleryAccessWhere()
 * returns an empty fragment). Derived from galleryAccessWhere() so this
 * stays the single definition of the model.
 */
async function accessibleGalleryIds(
  s: SessionContext,
  tenantId: string
): Promise<string[] | null> {
  const access = galleryAccessWhere(s);
  if (Object.keys(access).length === 0) return null;
  const rows = await prisma.gallery.findMany({
    where: { tenantId, ...access },
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

export async function registerAnalyticsRoutes(app: FastifyInstance) {
  // Pre-Handler: Feature-Flag-Check. Wenn nicht aktiv → 404 fuer alle
  // /analytics/*-Routes. Damit ist der gesamte Endpunkt-Surface unsichtbar
  // ohne Plan.
  async function requireFeature(
    req: FastifyRequest,
    reply: FastifyReply
  ): Promise<SessionContext | null> {
    const s = req.requireAuth();
    const enabled = await isFeatureEnabled(req.tenantId!, "advanced_analytics");
    if (!enabled) {
      reply.status(404).send({ error: "not_found" });
      return null;
    }
    return s;
  }

  // ============================================================================
  // GET /analytics/overview
  // ============================================================================
  // Tenant-weite Aggregation. Pragmatisch in einem Roundtrip, mehrere
  // Queries parallel via Promise.all.
  //
  // Access model (lib/gallery-access.ts): every number and list only covers
  // the galleries the caller may access. For the studio owner that is the
  // whole studio and no filter is added. For everybody else the accessible
  // gallery ids are resolved once through galleryAccessWhere() and every
  // query, Prisma and raw SQL alike, is restricted to that id list (bound
  // as a parameter, never interpolated).
  //
  // Print-shop orders and revenue are studio-wide money figures, not per
  // gallery. Like the print-shop routes they are for owner/admin only;
  // members get 0 so the response keeps its shape (the frontend then shows
  // "selections complete" instead of the revenue card).
  app.get<{ Querystring: { days?: string } }>(
    "/analytics/overview",
    async (req, reply) => {
      const s = await requireFeature(req, reply);
      if (!s) return;
      const days = Math.min(
        DAYS_MAX,
        Math.max(1, parseInt(req.query.days ?? String(DAYS_DEFAULT), 10) || DAYS_DEFAULT)
      );
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
      const tenantId = req.tenantId!;

      // null = unrestricted (owner), otherwise the accessible gallery ids.
      const scope = await accessibleGalleryIds(s, tenantId);
      const galleryScope: Prisma.GalleryWhereInput = scope
        ? { tenantId, id: { in: scope } }
        : { tenantId };
      const sqlScope = (column: string) =>
        scope
          ? Prisma.sql`AND ${Prisma.raw(column)} = ANY(${scope}::uuid[])`
          : Prisma.empty;
      // events.targetId is text, not uuid
      const eventScope = scope
        ? Prisma.sql`AND "targetId" = ANY(${scope}::text[])`
        : Prisma.empty;
      const seesRevenue = s.user.role === "owner" || s.user.role === "admin";
      const paidStatuses = ["paid", "confirmed", "in_production", "shipped", "delivered"];

      const [
        totalGalleries,
        totalFiles,
        visitsTotal,
        likesTotal,
        commentsTotal,
        finalizedTotal,
        printOrdersTotal,
        dailyVisits,
        dailyLikes,
        topByVisits,
        topByLikes,
        printRevenue,
      ] = await Promise.all([
        // Statische Counts (nicht zeitbeschraenkt)
        prisma.gallery.count({ where: galleryScope }),
        prisma.file.count({
          where: { gallery: galleryScope },
        }),

        // Visits = share.unlock-Events
        prisma.event.count({
          where: {
            tenantId,
            action: "share.unlock",
            targetType: "gallery",
            ...(scope ? { targetId: { in: scope } } : {}),
            createdAt: { gte: since },
          },
        }),

        // Likes
        prisma.selection.count({
          where: {
            liked: true,
            file: { gallery: galleryScope },
            createdAt: { gte: since },
          },
        }),

        // Comments
        prisma.comment.count({
          where: {
            file: { gallery: galleryScope },
            createdAt: { gte: since },
          },
        }),

        // Finalized Selections (Engagement-Konversion 'Auswahl fertig')
        prisma.galleryAccess.count({
          where: {
            gallery: galleryScope,
            finalizedAt: { gte: since },
          },
        }),

        // Print-Shop-Orders (nur wenn Feature aktiv — sonst Tabelle leer)
        seesRevenue
          ? prisma.printOrder.count({
              where: {
                tenantId,
                createdAt: { gte: since },
                status: { in: paidStatuses },
              },
            })
          : Promise.resolve(0),

        // Daily-Visits-Chart (Zeitserie)
        prisma.$queryRaw<Array<{ day: Date; count: bigint }>>(Prisma.sql`
          SELECT DATE_TRUNC('day', "createdAt") AS day, COUNT(*)::bigint AS count
          FROM events
          WHERE "tenantId" = ${tenantId}::uuid
            AND action = 'share.unlock'
            AND "targetType" = 'gallery'
            ${eventScope}
            AND "createdAt" >= ${since}
          GROUP BY day
          ORDER BY day ASC
        `),

        // Daily-Likes-Chart
        prisma.$queryRaw<Array<{ day: Date; count: bigint }>>(Prisma.sql`
          SELECT DATE_TRUNC('day', s."createdAt") AS day, COUNT(*)::bigint AS count
          FROM selections s
          JOIN files f ON f.id = s."fileId"
          JOIN galleries g ON g.id = f."galleryId"
          WHERE g."tenantId" = ${tenantId}::uuid
            ${sqlScope("g.id")}
            AND s.liked = true
            AND s."createdAt" >= ${since}
          GROUP BY day
          ORDER BY day ASC
        `),

        // Top 5 Galerien nach Visits
        prisma.$queryRaw<
          Array<{ galleryId: string; title: string; slug: string; visits: bigint }>
        >(Prisma.sql`
          SELECT g.id AS "galleryId", g.title, g.slug, COUNT(e.id)::bigint AS visits
          FROM galleries g
          LEFT JOIN events e
            ON e."targetId" = g.id::text
            AND e.action = 'share.unlock'
            AND e."targetType" = 'gallery'
            AND e."createdAt" >= ${since}
          WHERE g."tenantId" = ${tenantId}::uuid
            ${sqlScope("g.id")}
          GROUP BY g.id, g.title, g.slug
          ORDER BY visits DESC NULLS LAST
          LIMIT 5
        `),

        // Top 5 Galerien nach Likes
        prisma.$queryRaw<
          Array<{ galleryId: string; title: string; slug: string; likes: bigint }>
        >(Prisma.sql`
          SELECT g.id AS "galleryId", g.title, g.slug, COUNT(s.id)::bigint AS likes
          FROM galleries g
          -- über die Freigabe-Links der Galerie, damit Likes in Sammel-
          -- galerien (#104) dort zählen und nicht bei der Quellgalerie
          LEFT JOIN gallery_access ga ON ga."galleryId" = g.id
          LEFT JOIN selections s
            ON s."accessId" = ga.id AND s.liked = true
            AND s."createdAt" >= ${since}
          WHERE g."tenantId" = ${tenantId}::uuid
            ${sqlScope("g.id")}
          GROUP BY g.id, g.title, g.slug
          ORDER BY likes DESC NULLS LAST
          LIMIT 5
        `),

        // Print-Shop-Revenue (Brutto-Total von bezahlten Orders: paidAt gesetzt)
        seesRevenue
          ? prisma.printOrder.aggregate({
              where: {
                tenantId,
                createdAt: { gte: since },
                paidAt: { not: null },
                status: { in: paidStatuses },
              },
              _sum: { totalCents: true },
            })
          : Promise.resolve(null),
      ]);

      // Storage-Trend: kumulative Summe der File-sizeBytes ueber Zeit.
      // Wir bucketten in Wochen damit das Chart bei langen Zeitraeumen
      // nicht 365 Punkte hat.
      const bucketDays = days > 90 ? 7 : 1;
      // Fixed literal, never user input.
      const bucketUnit = Prisma.raw(bucketDays > 1 ? "'week'" : "'day'");
      const storageTrendRaw = await prisma.$queryRaw<
        Array<{ day: Date; bytes: bigint }>
      >(Prisma.sql`
        SELECT DATE_TRUNC(${bucketUnit}, files."createdAt") AS day,
               SUM(files."sizeBytes")::bigint AS bytes
        FROM files
        JOIN galleries ON galleries.id = files."galleryId"
        WHERE galleries."tenantId" = ${tenantId}::uuid
          ${sqlScope("galleries.id")}
          AND files."createdAt" >= ${since}
        GROUP BY day
        ORDER BY day ASC
      `);
      // Kumulieren
      let cumulative = 0;
      const storageTrend = storageTrendRaw.map((row) => {
        cumulative += Number(row.bytes);
        return { day: row.day, bytesAdded: Number(row.bytes), cumulative };
      });

      return {
        range: { days, since: since.toISOString() },
        totals: {
          galleries: totalGalleries,
          files: totalFiles,
          visits: visitsTotal,
          likes: likesTotal,
          comments: commentsTotal,
          finalizedSelections: finalizedTotal,
          printOrders: printOrdersTotal,
          printRevenueCents: Number(printRevenue?._sum.totalCents ?? 0n),
        },
        trends: {
          dailyVisits: dailyVisits.map((d) => ({
            day: d.day,
            count: Number(d.count),
          })),
          dailyLikes: dailyLikes.map((d) => ({
            day: d.day,
            count: Number(d.count),
          })),
          storage: storageTrend,
        },
        top: {
          byVisits: topByVisits.map((r) => ({
            galleryId: r.galleryId,
            title: r.title,
            slug: r.slug,
            visits: Number(r.visits),
          })),
          byLikes: topByLikes.map((r) => ({
            galleryId: r.galleryId,
            title: r.title,
            slug: r.slug,
            likes: Number(r.likes),
          })),
        },
      };
    }
  );

  // ============================================================================
  // GET /analytics/galleries/:id/funnel
  // ============================================================================
  // Engagement-Funnel pro Galerie:
  //   1. Visitors    — eindeutige share.unlock-Events (per actorId,
  //                     Anonymous = 1 pro NULL)
  //   2. Engaged     — Visitors die mind. 1 Like/Pick/Comment hatten
  //   3. Finalized   — Visitors die ihre Auswahl finalisiert haben
  //   4. Converted   — Visitors die eine Print-Order ausgeloest haben
  //                     (wenn Print-Shop aktiv ist; sonst weggelassen)
  app.get<{ Params: { id: string }; Querystring: { days?: string } }>(
    "/analytics/galleries/:id/funnel",
    async (req, reply) => {
      const s = await requireFeature(req, reply);
      if (!s) return;
      const days = Math.min(
        DAYS_MAX,
        Math.max(1, parseInt(req.query.days ?? String(DAYS_DEFAULT), 10) || DAYS_DEFAULT)
      );
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
      const tenantId = req.tenantId!;

      // Same access model as every other gallery route: a gallery the
      // caller may not access answers exactly like a missing one.
      const gallery = await prisma.gallery.findFirst({
        where: { id: req.params.id, tenantId, ...galleryAccessWhere(s) },
        select: { id: true },
      });
      if (!gallery) return reply.status(404).send({ error: "not_found" });

      const galleryId = gallery.id;

      const [visitorRows, engagedRows, finalizedCount, printOrdersCount] =
        await Promise.all([
          // Eindeutige Visitors via DISTINCT actorId aus share.unlock.
          // targetId ist text (NICHT uuid), daher kein ::uuid-Cast auf
          // den Vergleichswert — Postgres wuerde sonst text=uuid
          // pruefen und schreit 42883.
          prisma.$queryRaw<Array<{ visitors: bigint }>>`
            SELECT COUNT(DISTINCT COALESCE("actorId", "ipAddress")) AS visitors
            FROM events
            WHERE "tenantId" = ${tenantId}::uuid
              AND action = 'share.unlock'
              AND "targetType" = 'gallery'
              AND "targetId" = ${galleryId}
              AND "createdAt" >= ${since}
          `,

          // Engaged = die einen Eintrag in selections oder comments haben
          prisma.$queryRaw<Array<{ engaged: bigint }>>`
            SELECT COUNT(DISTINCT engaged_actor) AS engaged
            FROM (
              SELECT s."accessId" AS engaged_actor
              FROM selections s
              JOIN gallery_access ga ON ga.id = s."accessId"
              WHERE ga."galleryId" = ${galleryId}::uuid
                AND s."createdAt" >= ${since}
                AND (s.liked = true OR s.status = 'pick')
              UNION
              SELECT c."accessId" AS engaged_actor
              FROM comments c
              WHERE c."galleryId" = ${galleryId}::uuid
                AND c."createdAt" >= ${since}
            ) sub
            WHERE engaged_actor IS NOT NULL
          `,

          prisma.galleryAccess.count({
            where: {
              galleryId,
              finalizedAt: { gte: since },
            },
          }),

          prisma.printOrder.count({
            where: {
              galleryId,
              createdAt: { gte: since },
              status: { in: ["paid", "confirmed", "in_production", "shipped", "delivered"] },
            },
          }),
        ]);

      const visitors = Number(visitorRows[0]?.visitors ?? 0n);
      const engaged = Number(engagedRows[0]?.engaged ?? 0n);

      return {
        range: { days, since: since.toISOString() },
        // label ist nur der FALLBACK, falls das Frontend einen Schritt noch
        // nicht kennt. Angezeigt wird die Uebersetzung zu key (Dictionary-
        // Sektion settings.catalogFunnel*Label). Neuen Schritt ergaenzen
        // heisst: hier eintragen UND vier Keys im Frontend anlegen — die
        // i18n-Pruefung meldet fehlende.
        steps: [
          { key: "visitors", label: "Besucher", count: visitors },
          {
            key: "engaged",
            label: "Engagiert (Like/Pick/Kommentar)",
            count: engaged,
          },
          {
            key: "finalized",
            label: "Auswahl finalisiert",
            count: finalizedCount,
          },
          {
            key: "converted",
            label: "Bestellung aufgegeben",
            count: printOrdersCount,
          },
        ],
      };
    }
  );
}
