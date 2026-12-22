/**
 * Lumio API — Branding Routes
 *
 *   GET    /brandings                — alle Branding-Profile des Tenants
 *   POST   /brandings                — neues Branding-Profil
 *   GET    /brandings/:id            — Details
 *   PATCH  /brandings/:id            — Profil updaten
 *   DELETE /brandings/:id            — Profil löschen (vorsichtig: Galerien orphanen)
 *
 *   POST   /brandings/:id/assets     — Presigned PUT für Logo/Favicon
 *   POST   /brandings/:id/assets/complete — Upload registrieren
 *
 * Logo/Favicon werden als S3-Keys gespeichert (nicht als externe URLs).
 * Beim Ausliefern an Public-Galerien werden Presigned-GET-URLs erzeugt.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { prisma } from "../db.js";
import { checkFeatureAvailable, withPlanLimit } from "../services/usage.js";
import { presignPut } from "../services/storage.js";
import { deleteTenantAsset, presignTenantAsset } from "../services/branding.js";
import { logEvent } from "../services/audit.js";

const colorRegex = /^#[0-9a-fA-F]{6}$/;

/**
 * Custom-CSS wird im Customer-View über einen <style>-Block eingebettet.
 * React escaped dort NICHT (dangerouslySetInnerHTML), also würde ein
 * Wert wie `</style><script>…</script>` ausbrechen und im Browser der
 * Galerie-Besucher (= Kunden des Studios) JS ausführen → Stored XSS.
 *
 * Schutz: Innerhalb eines <style>-Elements (HTML "raw text") kann NUR
 * die Sequenz `</style` das Element beenden — `<script>` o.ä. sind dort
 * inerter Text, und Entities werden nicht dekodiert. Wir neutralisieren
 * daher gezielt jedes `</style` (case-insensitive), indem wir einen
 * Backslash einschieben (`<\/style`). Damit ist ein Tag-Breakout
 * strukturell unmöglich, ohne legitimes CSS kaputtzumachen (z.B. inline-
 * SVG-Daten-URIs in url(), die < und > enthalten dürfen).
 */
function sanitizeCustomCss(input: string): string {
  return input.replace(/<\/(style)/gi, "<\\/$1");
}

/**
 * fontFamily wird im Customer-View NICHT über React (escaped), sondern
 * roh in einen <style>-Block interpoliert (GalleryShell setzt
 * `font-family: <fontFamily>` in ein dangerouslySetInnerHTML-<style>).
 * Ein Wert wie `x</style><script>…</script>` oder `x;}…{` würde damit aus
 * der CSS-Deklaration UND aus dem <style>-Element ausbrechen → Stored XSS
 * im Browser der Galerie-Besucher (= Kunden des Studios).
 *
 * Ein echter Font-Familienname besteht nur aus Buchstaben, Ziffern,
 * Leerzeichen, Bindestrich und Unterstrich ("Playfair Display",
 * "IBM Plex Sans", "Source Sans 3"). Wir erzwingen genau diese Whitelist
 * und entfernen alles andere — damit ist ein Breakout strukturell
 * unmöglich, ohne legitime Namen kaputtzumachen. Bleibt nach dem Filtern
 * nichts übrig, fällt der Default "Inter" ein.
 */
function sanitizeFontFamily(input: string): string {
  const cleaned = input.replace(/[^A-Za-z0-9 _-]/g, "").replace(/\s+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : "Inter";
}

const fontFamilyField = z
  .string()
  .min(1)
  .max(100)
  .transform(sanitizeFontFamily);

const customCssField = z
  .string()
  .max(20_000)
  .transform(sanitizeCustomCss)
  .nullable()
  .optional();

const createBrandingSchema = z.object({
  name: z.string().min(1).max(100),
  primaryColor: z.string().regex(colorRegex).default("#0f172a"),
  accentColor: z.string().regex(colorRegex).default("#FF4D2E"),
  fontFamily: fontFamilyField.default("Inter"),
  introText: z.string().max(2000).nullable().optional(),
  footerText: z.string().max(500).nullable().optional(),
  customCss: customCssField,
});

const updateBrandingSchema = createBrandingSchema.partial();

const initAssetSchema = z.object({
  kind: z.enum(["logo", "logoLight", "favicon"]),
  contentType: z
    .string()
    .refine(
      (v) =>
        v === "image/png" ||
        v === "image/jpeg" ||
        v === "image/webp" ||
        v === "image/svg+xml" ||
        v === "image/x-icon" ||
        v === "image/vnd.microsoft.icon",
      "Only PNG, JPEG, WEBP, SVG or ICO allowed"
    ),
  // 10 MiB Cap (Logos/Favicons sind klein; verhindert 50-MB-RAWs).
  sizeBytes: z.number().int().positive().max(10 * 1024 * 1024),
});

const completeAssetSchema = z.object({
  kind: z.enum(["logo", "logoLight", "favicon"]),
  key: z.string().min(1),
});

async function ownBranding(req: {
  tenantId: string;
  session: { user: { id: string } } | null;
}, id: string) {
  if (!req.session) return null;
  return prisma.branding.findFirst({
    where: { id, tenantId: req.tenantId },
  });
}

function extensionFor(contentType: string): string {
  if (contentType === "image/jpeg") return "jpg";
  if (contentType === "image/svg+xml") return "svg";
  if (contentType === "image/x-icon" || contentType === "image/vnd.microsoft.icon")
    return "ico";
  return "png";
}

// Branding-Datensatz mit aufgelösten Asset-URLs anreichern. logoUrl/
// logoLightUrl/faviconUrl in der DB sind Storage-Keys — der Browser
// braucht echte, signierte URLs, um die Bilder zu laden.
//
// 24h TTL ist großzügig, weil Studio-Sessions länger laufen können.
// A stored URL or a key outside the tenant's prefix is returned as null.
async function serializeBranding<
  T extends {
    logoUrl: string | null;
    logoLightUrl: string | null;
    faviconUrl: string | null;
  }
>(tenantId: string, branding: T): Promise<T> {
  const ttl = 24 * 3600;
  const [logoUrl, logoLightUrl, faviconUrl] = await Promise.all([
    presignTenantAsset(tenantId, branding.logoUrl, ttl),
    presignTenantAsset(tenantId, branding.logoLightUrl, ttl),
    presignTenantAsset(tenantId, branding.faviconUrl, ttl),
  ]);
  return {
    ...branding,
    logoUrl,
    logoLightUrl,
    faviconUrl,
  };
}

export async function registerBrandingRoutes(app: FastifyInstance) {
  // -------------------------------------------------------------------------
  // GET /brandings
  // -------------------------------------------------------------------------
  app.get("/brandings", async (req) => {
    req.requireAuth();
    const brandings = await prisma.branding.findMany({
      where: { tenantId: req.tenantId },
      orderBy: { createdAt: "asc" },
    });
    const tenant = await prisma.tenant.findUnique({
      where: { id: req.tenantId },
      select: { brandingId: true },
    });
    return {
      brandings: await Promise.all(
        brandings.map((b) => serializeBranding(req.tenantId, b))
      ),
      defaultBrandingId: tenant?.brandingId ?? null,
    };
  });

  // -------------------------------------------------------------------------
  // POST /brandings
  // -------------------------------------------------------------------------
  app.post("/brandings", async (req, reply) => {
    const s = req.requireAuth();
    const body = createBrandingSchema.parse(req.body);

    // Plan-Limit-Check: Branding-Slot frei?
    const created = await withPlanLimit(
      req.tenantId,
      (db) => checkFeatureAvailable(req.tenantId, "branding", db),
      (db) =>
        db.branding.create({
          data: {
            tenantId: req.tenantId,
            name: body.name,
            primaryColor: body.primaryColor,
            accentColor: body.accentColor,
            fontFamily: body.fontFamily,
            introText: body.introText ?? null,
            footerText: body.footerText ?? null,
            customCss: body.customCss ?? null,
          },
        })
    );
    if (!created.ok) return reply.status(402).send(created);
    const branding = created.value;
    await logEvent({
      tenantId: req.tenantId,
      actorType: "user",
      actorId: s.user.id,
      action: "branding.create",
      targetType: "branding",
      targetId: branding.id,
      payload: { name: body.name },
      ipAddress: req.ip,
    });
    return reply.status(201).send({ branding: await serializeBranding(req.tenantId, branding) });
  });

  // -------------------------------------------------------------------------
  // GET /brandings/:id
  // -------------------------------------------------------------------------
  app.get<{ Params: { id: string } }>(
    "/brandings/:id",
    async (req, reply) => {
      req.requireAuth();
      const branding = await ownBranding(req, req.params.id);
      if (!branding) return reply.status(404).send({ error: "not_found" });
      return { branding: await serializeBranding(req.tenantId, branding) };
    }
  );

  // -------------------------------------------------------------------------
  // PATCH /brandings/:id
  // -------------------------------------------------------------------------
  app.patch<{ Params: { id: string } }>(
    "/brandings/:id",
    async (req, reply) => {
      const s = req.requireAuth();
      const existing = await ownBranding(req, req.params.id);
      if (!existing) return reply.status(404).send({ error: "not_found" });

      const body = updateBrandingSchema.parse(req.body);
      const branding = await prisma.branding.update({
        where: { id: existing.id },
        data: {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.primaryColor !== undefined
            ? { primaryColor: body.primaryColor }
            : {}),
          ...(body.accentColor !== undefined
            ? { accentColor: body.accentColor }
            : {}),
          ...(body.fontFamily !== undefined
            ? { fontFamily: body.fontFamily }
            : {}),
          ...(body.introText !== undefined
            ? { introText: body.introText }
            : {}),
          ...(body.footerText !== undefined
            ? { footerText: body.footerText }
            : {}),
          ...(body.customCss !== undefined
            ? { customCss: body.customCss }
            : {}),
        },
      });
      const changedFields = Object.entries(body)
        .filter(([, v]) => v !== undefined)
        .map(([k]) => k);
      await logEvent({
        tenantId: req.tenantId,
        actorType: "user",
        actorId: s.user.id,
        action: "branding.update",
        targetType: "branding",
        targetId: branding.id,
        payload: { fields: changedFields },
        ipAddress: req.ip,
      });
      return { branding: await serializeBranding(req.tenantId, branding) };
    }
  );

  // -------------------------------------------------------------------------
  // DELETE /brandings/:id
  // -------------------------------------------------------------------------
  // Beim Löschen werden Galerien, die dieses Branding nutzen, auf null
  // gesetzt (Prisma onDelete: SetNull wäre sauberer; hier per Update).
  app.delete<{ Params: { id: string } }>(
    "/brandings/:id",
    async (req, reply) => {
      const s = req.requireAuth();
      const existing = await ownBranding(req, req.params.id);
      if (!existing) return reply.status(404).send({ error: "not_found" });

      // Wenn dies der Tenant-Default ist: Default löschen
      await prisma.tenant.updateMany({
        where: { id: req.tenantId, brandingId: existing.id },
        data: { brandingId: null },
      });

      // S3-Assets aufräumen (only keys under the tenant's own prefix)
      for (const value of [existing.logoUrl, existing.logoLightUrl, existing.faviconUrl]) {
        await deleteTenantAsset(req.tenantId, value).catch(() => {});
      }
      await prisma.branding.delete({ where: { id: existing.id } });
      await logEvent({
        tenantId: req.tenantId,
        actorType: "user",
        actorId: s.user.id,
        action: "branding.delete",
        targetType: "branding",
        targetId: existing.id,
        payload: { name: existing.name },
        ipAddress: req.ip,
      });
      return reply.status(204).send();
    }
  );

  // -------------------------------------------------------------------------
  // PUT /brandings/:id/default — als Tenant-Default setzen
  // -------------------------------------------------------------------------
  app.put<{ Params: { id: string } }>(
    "/brandings/:id/default",
    async (req, reply) => {
      const s = req.requireAuth();
      if (s.user.role !== "owner" && s.user.role !== "admin") {
        return reply.status(403).send({ error: "forbidden" });
      }
      const existing = await ownBranding(req, req.params.id);
      if (!existing) return reply.status(404).send({ error: "not_found" });

      await prisma.tenant.update({
        where: { id: req.tenantId },
        data: { brandingId: existing.id },
      });
      await logEvent({
        tenantId: req.tenantId,
        actorType: "user",
        actorId: s.user.id,
        action: "branding.set_default",
        targetType: "branding",
        targetId: existing.id,
        ipAddress: req.ip,
      });
      return { ok: true };
    }
  );

  // -------------------------------------------------------------------------
  // POST /brandings/:id/assets — Presigned PUT
  // -------------------------------------------------------------------------
  app.post<{ Params: { id: string } }>(
    "/brandings/:id/assets",
    async (req, reply) => {
      req.requireAuth();
      const existing = await ownBranding(req, req.params.id);
      if (!existing) return reply.status(404).send({ error: "not_found" });

      const body = initAssetSchema.parse(req.body);
      const ext = extensionFor(body.contentType);
      const key = `t/${req.tenantId}/brand/${existing.id}/${body.kind}.${ext}`;

      const uploadUrl = await presignPut({
        key,
        contentType: body.contentType,
        contentLength: body.sizeBytes,
      });

      return {
        key,
        uploadUrl,
        headers: { "Content-Type": body.contentType },
      };
    }
  );

  // -------------------------------------------------------------------------
  // POST /brandings/:id/assets/complete
  // -------------------------------------------------------------------------
  app.post<{ Params: { id: string } }>(
    "/brandings/:id/assets/complete",
    async (req, reply) => {
      req.requireAuth();
      const existing = await ownBranding(req, req.params.id);
      if (!existing) return reply.status(404).send({ error: "not_found" });

      const body = completeAssetSchema.parse(req.body);

      // Sicherheitscheck: Key muss zum Branding gehören
      if (
        !body.key.startsWith(`t/${req.tenantId}/brand/${existing.id}/`) ||
        body.key.includes("..")
      ) {
        return reply.status(403).send({ error: "forbidden" });
      }

      // Field-Mapping: kind → DB-Spalte / S3-Key. Wir mappen einmal
      // hier oben damit unten der Update + Cleanup einheitlich ist.
      const fieldMap = {
        logo: "logoUrl",
        logoLight: "logoLightUrl",
        favicon: "faviconUrl",
      } as const;
      const field = fieldMap[body.kind];
      const oldKey =
        body.kind === "logo"
          ? existing.logoUrl
          : body.kind === "logoLight"
          ? existing.logoLightUrl
          : existing.faviconUrl;

      // Altes File aufräumen, falls anderer Key (own prefix only)
      if (oldKey !== body.key) {
        await deleteTenantAsset(req.tenantId, oldKey).catch(() => {});
      }

      const branding = await prisma.branding.update({
        where: { id: existing.id },
        data: { [field]: body.key },
      });

      return { branding: await serializeBranding(req.tenantId, branding) };
    }
  );

  // -------------------------------------------------------------------------
  // DELETE /brandings/:id/assets/:kind — Asset entfernen
  // -------------------------------------------------------------------------
  app.delete<{ Params: { id: string; kind: string } }>(
    "/brandings/:id/assets/:kind",
    async (req, reply) => {
      req.requireAuth();
      const existing = await ownBranding(req, req.params.id);
      if (!existing) return reply.status(404).send({ error: "not_found" });

      const kind = req.params.kind;
      if (
        kind !== "logo" &&
        kind !== "logoLight" &&
        kind !== "favicon"
      ) {
        return reply.status(400).send({ error: "bad_kind" });
      }

      const fieldMap = {
        logo: "logoUrl",
        logoLight: "logoLightUrl",
        favicon: "faviconUrl",
      } as const;
      const field = fieldMap[kind];
      const oldKey =
        kind === "logo"
          ? existing.logoUrl
          : kind === "logoLight"
          ? existing.logoLightUrl
          : existing.faviconUrl;
      await deleteTenantAsset(req.tenantId, oldKey).catch(() => {});
      const branding = await prisma.branding.update({
        where: { id: existing.id },
        data: { [field]: null },
      });
      return { branding: await serializeBranding(req.tenantId, branding) };
    }
  );
}
