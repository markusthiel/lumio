/**
 * Lumio API — Tenant Settings Routes
 *
 *   GET   /settings                      — aktuelle Tenant-Settings
 *   PATCH /settings                      — Settings updaten (Text-Watermark)
 *   POST  /settings/watermark-image      — Presigned-URL für Bild-Upload
 *   POST  /settings/watermark-image/complete — Upload abschließen
 *   DELETE /settings/watermark-image     — Bild-Watermark entfernen
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { promises as dns } from "node:dns";

import { prisma } from "../db.js";
import { isBlockedIp, requestPublicHttps } from "../lib/ssrf-guard.js";
import { config } from "../config.js";
import { isSupportFormEnabled } from "./support.js";
import {
  zipPartDefaultMib,
  zipPartHardCapMib,
} from "../services/zip-part-limit.js";
import { checkFeatureAvailable, computeStorageBytes } from "../services/usage.js";
import { validateSlugFormat } from "../services/slugs.js";
import {
  STUDIO_NOTIFICATION_EVENTS,
  resolveStudioPrefs,
  sanitizeStudioPrefs,
} from "../services/notifications.js";
import {
  defaultAllowedKinds,
  ALL_FILE_KINDS,
} from "../services/upload-allow.js";
import {
  presignPut,
  deleteObject,
} from "../services/storage.js";
import { MAIL_LOCALES } from "../services/mail-i18n.js";
import {
  customDomainChange,
  findCustomDomainOwner,
  slugHostTaken,
  tenantUniqueConflict,
  validateNewCustomDomain,
} from "../lib/custom-domain.js";

const updateSettingsSchema = z.object({
  /** Oeffentlicher Anzeigename des Studios. Vom Owner/Admin
   *  editierbar — sichtbar auf der Login-Seite, in allen Mails,
   *  im Welcome-Flow. Wenn leerer String oder null, faellt alles
   *  auf den internen Verwaltungsnamen (tenant.name) zurueck. */
  displayName: z
    .string()
    .max(120)
    .nullable()
    .optional()
    .transform((v) => {
      if (v === undefined) return undefined;
      if (v === null) return null;
      const trimmed = v.trim();
      return trimmed ? trimmed : null;
    }),
  /** Tenant-Slug = Login-Subdomain (<slug>.lumio-cloud.de). Nur der
   *  Owner darf ihn ändern (Berechtigung wird in der Route geprüft).
   *  Roh entgegennehmen; Format/Reserviert/Verfügbarkeit prüft die
   *  Route via validateSlugFormat + DB-Lookup. */
  /** Sprache der Mails an die KUNDEN dieses Studios (Galerie-Einladung,
   *  Ablauf-Hinweis). Nicht die Sprache der Oberflaeche und nicht die der
   *  Mails ans Team — letztere haengt pro Person an User.locale.
   *  null = Instanz-Default (DEFAULT_MAIL_LOCALE). */
  mailLocale: z.enum(MAIL_LOCALES).nullable().optional(),
  slug: z.string().max(40).optional(),
  watermarkText: z.string().max(200).nullable().optional(),
  // Taken raw: the route checks format and reserved hosts only when the
  // value differs from the stored one (lib/custom-domain.ts), so an
  // unchanged legacy value never blocks saving other fields.
  customDomain: z.string().max(253).nullable().optional(),
  /** Pro-File Upload-Limit in MiB. Null = ENV-Default verwenden.
   * API-Validation greift nicht hier (Schema kennt kein Hard-Cap),
   * sondern in der PATCH-Route. */
  maxUploadMib: z.number().int().positive().nullable().optional(),
  /** Max. Größe pro Download-Paket (Teil-ZIP) in MiB. Null = ENV-Default.
   * Hard-Cap-Prüfung greift in der PATCH-Route. */
  zipPartMaxMib: z.number().int().positive().nullable().optional(),
  /** Erlaubte Datei-Arten beim Upload. Null/leer = ENV-Default erben. */
  uploadAllowedKinds: z
    .array(z.enum(["image", "heic", "raw", "video", "pdf", "other"]))
    .nullable()
    .optional(),
});

const initWatermarkUploadSchema = z.object({
  contentType: z.string().refine(
    (v) => v === "image/png" || v === "image/jpeg",
    "Only PNG or JPEG allowed"
  ),
  sizeBytes: z.number().int().positive().max(20 * 1024 * 1024), // 20 MiB
});

export async function registerSettingsRoutes(app: FastifyInstance) {
  // -------------------------------------------------------------------------
  // GET /instance — öffentliche Instanz-Flags (kein Auth)
  // -------------------------------------------------------------------------
  // Damit das Frontend weiß, in welchem Modus die Instanz läuft, statt
  // Billing-Endpoints ins Leere zu rufen (Self-Host: "Route not found"
  // auf der Konto-Seite, GitHub-Feedback). Bewusst nur unkritische Flags.
  app.get("/instance", async () => ({
    billingEnabled: config.BILLING_ENABLED,
    deploymentMode: config.DEPLOYMENT_MODE,
    // Steuert, ob das Studio den Support-Button zeigt. False bei
    // Self-Hosting und wenn keine Zieladresse konfiguriert ist —
    // ein Formular, das ins Leere laeuft, ist schlimmer als keins.
    supportFormEnabled: isSupportFormEnabled(),
  }));

  // -------------------------------------------------------------------------
  // GET /account/storage — Speicherverbrauch des Tenants (Auth)
  // -------------------------------------------------------------------------
  // Unabhängig vom Billing registriert: auch Self-Hoster ohne Plan-Limits
  // sollen ihren Verbrauch sehen (Originale + Renditions getrennt).
  app.get("/account/storage", async (req, reply) => {
    req.requireAuth();
    if (!req.tenantId) {
      return reply.status(401).send({ error: "tenant_unknown" });
    }
    const b = await computeStorageBytes(req.tenantId);
    // BigInt → Number: sicher bis 2^53 Bytes (~9 PB), weit jenseits real.
    return {
      originalsBytes: Number(b.originalsBytes),
      renditionsBytes: Number(b.renditionsBytes),
      totalBytes: Number(b.originalsBytes + b.renditionsBytes),
    };
  });

  // -------------------------------------------------------------------------
  // GET /settings
  // -------------------------------------------------------------------------
  app.get("/settings", async (req, reply) => {
    req.requireAuth();
    const tenant = await prisma.tenant.findUnique({
      where: { id: req.tenantId },
      select: {
        id: true,
        slug: true,
        name: true,
        displayName: true,
        locale: true,
        watermarkText: true,
        watermarkImageKey: true,
        customDomain: true,
        maxUploadMib: true,
        zipPartMaxMib: true,
        uploadAllowedKinds: true,
      },
    });
    if (!tenant) return reply.status(404).send({ error: "not_found" });
    return {
      tenant,
      // Hilfsinformationen damit das Frontend Default + Cap kennt,
      // ohne dass es die ENV-Variablen lesen muss.
      uploadLimits: {
        defaultMib: config.MAX_FILE_SIZE_MIB,
        hardCapMib: config.MAX_UPLOAD_HARD_CAP_MIB,
      },
      zipPartLimits: {
        defaultMib: zipPartDefaultMib(),
        hardCapMib: zipPartHardCapMib(),
      },
      allowedKinds: {
        // ENV-Default + alle waehlbaren Arten fuer die UI.
        default: defaultAllowedKinds(),
        all: ALL_FILE_KINDS,
      },
      // Deployment-Kontext fuer Mode-spezifische UI-Entscheidungen.
      // Single-Mode-Self-Hoster sollen z.B. die "Studio-URL"-Sektion
      // gar nicht sehen, weil bei ihnen Slug-Subdomains keine Rolle
      // spielen — sie nutzen ihre eigene Domain direkt.
      deployment: {
        mode: config.DEPLOYMENT_MODE,
        domainBase: config.LUMIO_DOMAIN_BASE ?? null,
        // Öffentliche IP des Lumio-Servers — wird im Studio in den
        // Custom-Domain-Setup-Anweisungen angezeigt, damit der Kunde
        // weiß, worauf er seinen A-Record richten muss. Wenn nicht
        // gesetzt, zeigt das UI generische Hinweise.
        publicIp: config.LUMIO_PUBLIC_IP ?? null,
      },
    };
  });

  // -------------------------------------------------------------------------
  // PATCH /settings
  // -------------------------------------------------------------------------
  // ---------------------------------------------------------------------------
  // E-Mail-Benachrichtigungen — Katalog + Einstellungen
  // ---------------------------------------------------------------------------
  app.get("/settings/notifications", async (req, reply) => {
    req.requireAuth();
    const t = await prisma.tenant.findUnique({
      where: { id: req.tenantId },
      select: {
        notificationPrefs: true,
        subscription: { select: { marketingEmailsEnabled: true } },
      },
    });
    if (!t) return reply.status(404).send({ error: "not_found" });
    return {
      events: STUDIO_NOTIFICATION_EVENTS.map((e) => ({
        key: e.key,
        label: e.label,
        description: e.description,
      })),
      prefs: resolveStudioPrefs(t.notificationPrefs),
      // null wenn kein BILLING_ENABLED / keine Subscription
      marketingEmailsEnabled: t.subscription?.marketingEmailsEnabled ?? null,
    };
  });

  /**
   * Persoenliche Mail-Sprache.
   *
   * Wird vom Sprachwaehler im Studio mitgeschrieben. Bewusst OHNE
   * Rollenpruefung: jede Person darf ihre eigene Sprache setzen, das ist
   * keine Studio-Einstellung. Die Oberflaeche selbst haengt weiterhin am
   * Cookie — dieser Wert gilt nur fuer Mails an diese Person, die ja
   * serverseitig entstehen, wenn niemand im Browser sitzt.
   *
   * Best-effort aus Sicht des Frontends: schlaegt der Aufruf fehl,
   * bleibt die Oberflaeche trotzdem umgestellt.
   */
  app.put("/settings/my-locale", async (req, reply) => {
    const s = req.requireAuth();
    const body = z
      .object({ locale: z.enum(MAIL_LOCALES).nullable() })
      .parse(req.body);
    await prisma.user.update({
      where: { id: s.user.id },
      data: { locale: body.locale },
    });
    return reply.send({ locale: body.locale });
  });

  app.put("/settings/notifications", async (req, reply) => {
    const s = req.requireAuth();
    if (s.user.role !== "owner" && s.user.role !== "admin") {
      return reply.status(403).send({ error: "forbidden" });
    }
    const body = z.object({ prefs: z.record(z.boolean()) }).parse(req.body);
    const clean = sanitizeStudioPrefs(body.prefs);
    const updated = await prisma.tenant.update({
      where: { id: req.tenantId },
      data: { notificationPrefs: clean },
      select: { notificationPrefs: true },
    });
    return { ok: true, prefs: resolveStudioPrefs(updated.notificationPrefs) };
  });

  app.patch("/settings", async (req, reply) => {
    const s = req.requireAuth();
    if (s.user.role !== "owner" && s.user.role !== "admin") {
      return reply.status(403).send({ error: "forbidden" });
    }
    const body = updateSettingsSchema.parse(req.body);

    // customDomain: only a real change is checked and written. Plan-Feature-
    // Check ZUERST, dann Format, reservierte Hosts und Konflikte. Sonst
    // würde jedes /settings-PATCH die Limit-Logik triggern, auch wenn der
    // User nur watermarkText ändert. A tenant may not use any host under the
    // base domain or the PUBLIC_URL host (only a super admin may give one).
    let domainUpdate: { customDomain?: string | null } = {};
    if (body.customDomain !== undefined) {
      const current = await prisma.tenant.findUnique({
        where: { id: req.tenantId },
        select: { customDomain: true },
      });
      const change = customDomainChange(body.customDomain, current?.customDomain);
      if (change.changed && change.normalizeOnly) {
        // Same host, legacy spelling: store it normalised unless another
        // tenant holds that form (then keep the row as it is).
        if (!(await findCustomDomainOwner(change.value!, req.tenantId))) {
          domainUpdate = { customDomain: change.value };
        }
      } else if (change.changed) {
        if (change.value) {
          if (config.BILLING_ENABLED && req.tenantId) {
            const check = await checkFeatureAvailable(req.tenantId, "customDomain");
            if (!check.ok) {
              return reply.status(402).send(check);
            }
          }
          const refused = await validateNewCustomDomain(change.value, {
            tenantId: req.tenantId,
            superAdmin: false,
          });
          if (refused) return reply.status(refused.status).send(refused.body);
        }
        domainUpdate = { customDomain: change.value };
      }
    }

    // maxUploadMib gegen Hard-Cap prüfen. null = zurück auf ENV-Default.
    if (
      body.maxUploadMib !== undefined &&
      body.maxUploadMib !== null &&
      body.maxUploadMib > config.MAX_UPLOAD_HARD_CAP_MIB
    ) {
      return reply.status(400).send({
        error: "exceeds_hard_cap",
        message: `Max upload size cannot exceed ${config.MAX_UPLOAD_HARD_CAP_MIB} MiB (hard cap).`,
        hardCapMib: config.MAX_UPLOAD_HARD_CAP_MIB,
      });
    }

    // zipPartMaxMib gegen Hard-Cap prüfen. null = zurück auf ENV-Default.
    if (
      body.zipPartMaxMib !== undefined &&
      body.zipPartMaxMib !== null &&
      body.zipPartMaxMib > zipPartHardCapMib()
    ) {
      return reply.status(400).send({
        error: "exceeds_hard_cap",
        message: `Download part size cannot exceed ${zipPartHardCapMib()} MiB (hard cap).`,
        hardCapMib: zipPartHardCapMib(),
      });
    }

    // Slug-Änderung: nur Owner, Format + Reserviert + Verfügbarkeit prüfen.
    // Unkritisch für bestehende Galerie-/Mail-Links (die laufen über
    // PUBLIC_URL, nicht über die Tenant-Subdomain) — betrifft nur die
    // Login-Subdomain.
    let slugUpdate: { slug?: string } = {};
    if (body.slug !== undefined) {
      if (s.user.role !== "owner") {
        return reply.status(403).send({
          error: "owner_only",
          message: "Nur der Owner kann den Studio-Namen ändern.",
        });
      }
      const newSlug = body.slug.trim().toLowerCase();
      const fmt = validateSlugFormat(newSlug);
      if (!fmt.ok) {
        return reply.status(400).send({
          error: "invalid_slug",
          message:
            fmt.message ??
            "Ungültiger Studio-Name (3–30 Zeichen, nur Kleinbuchstaben, Ziffern, Bindestriche).",
        });
      }
      const taken =
        (await prisma.tenant.findFirst({
          where: { slug: newSlug, NOT: { id: req.tenantId } },
          select: { id: true },
        })) ||
        // <slug>.<base> is another tenant's custom domain or a platform
        // host (see slugHostTaken).
        (await slugHostTaken(newSlug, req.tenantId));
      if (taken) {
        return reply.status(409).send({
          error: "slug_taken",
          message: "Dieser Studio-Name ist bereits vergeben.",
        });
      }
      slugUpdate = { slug: newSlug };
    }

    let tenant;
    try {
      tenant = await prisma.tenant.update({
        where: { id: req.tenantId },
        data: {
          ...slugUpdate,
          ...(body.displayName !== undefined
            ? { displayName: body.displayName }
            : {}),
          ...(body.mailLocale !== undefined ? { locale: body.mailLocale } : {}),
          ...(body.watermarkText !== undefined
            ? { watermarkText: body.watermarkText }
            : {}),
          ...domainUpdate,
          ...(body.maxUploadMib !== undefined
            ? { maxUploadMib: body.maxUploadMib }
            : {}),
          ...(body.zipPartMaxMib !== undefined
            ? { zipPartMaxMib: body.zipPartMaxMib }
            : {}),
          ...(body.uploadAllowedKinds !== undefined
            ? {
                uploadAllowedKinds:
                  body.uploadAllowedKinds && body.uploadAllowedKinds.length > 0
                    ? body.uploadAllowedKinds.join(",")
                    : null,
              }
            : {}),
        },
        select: {
          id: true,
          slug: true,
          name: true,
          displayName: true,
          locale: true,
          watermarkText: true,
          watermarkImageKey: true,
          customDomain: true,
          maxUploadMib: true,
          zipPartMaxMib: true,
          uploadAllowedKinds: true,
        },
      });
    } catch (err) {
      // Two requests raced past the checks above: same answer they give.
      const conflict = tenantUniqueConflict(err);
      if (conflict) return reply.status(conflict.status).send(conflict.body);
      throw err;
    }
    return { tenant };
  });

  // -------------------------------------------------------------------------
  // GET /settings/custom-domain/status
  // -------------------------------------------------------------------------
  // Diagnose für die Custom-Domain-Sektion im Studio. Pruefe ob die vom
  // Tenant eingetragene Domain (a) per DNS auf unsere Server-IP zeigt
  // und (b) ein gueltiges TLS-Zertifikat hat (Caddy laesst sich von
  // ausserhalb nicht direkt abfragen, also TLS-Handshake-Probe).
  //
  // Beide Checks koennen "pending" sein — DNS propagiert evtl. noch,
  // Caddy holt vielleicht gerade ein Cert. Das Frontend pollt diese
  // Route in kurzen Abstaenden, bis beides "ok" ist.
  app.get("/settings/custom-domain/status", async (req, reply) => {
    req.requireAuth();
    const tenant = await prisma.tenant.findUnique({
      where: { id: req.tenantId },
      select: { customDomain: true },
    });
    if (!tenant?.customDomain) {
      return { configured: false };
    }

    const domain = tenant.customDomain;
    const expectedIp = config.LUMIO_PUBLIC_IP ?? null;

    // DNS-Lookup mit kurzem Timeout, folgt CNAMEs automatisch. Only addresses
    // the check below may reach are returned: the domain is the studio's own
    // input, and "internal address" must look the same as "unknown host".
    let dnsResolved: string[] = [];
    let dnsCname: string | null = null;
    try {
      const results = await Promise.race([
        dns.resolve4(domain),
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error("dns_timeout")), 5000)
        ),
      ]);
      dnsResolved = results.filter((ip) => ip === expectedIp || !isBlockedIp(ip));
    } catch {
      // Not resolvable (yet): the empty list says so.
    }
    if (dnsResolved.length > 0) {
      try {
        const cnames = await dns.resolveCname(domain);
        if (cnames.length > 0) dnsCname = cnames[0];
      } catch {
        // Kein CNAME → kein Fehler, ist normal bei A-Records
      }
    }

    // Without LUMIO_PUBLIC_IP there is no expected value to compare against,
    // so any successful resolution counts as correct (see config.ts).
    const dnsCorrect =
      expectedIp !== null
        ? dnsResolved.includes(expectedIp)
        : dnsResolved.length > 0;

    // TLS-Probe: HEAD-Request gegen https://<domain>/health (existierender
    // unauthentifizierter Endpoint). Wenn TLS-Handshake durchlaeuft, ist
    // das Cert gueltig. Bei Fehlern unterscheiden wir grobe Klassen.
    let tlsStatus: "valid" | "pending" | "invalid" | "no_dns" = "no_dns";
    let tlsDetail: string | null = null;
    if (dnsResolved.length > 0) {
      try {
        // The domain is the studio's own input: only public addresses, plus
        // this server's own one, which can be private in a local network.
        await requestPublicHttps(`https://${domain}/health`, {
          method: "HEAD",
          timeoutMs: 5000,
          alsoAllow: expectedIp ?? undefined,
        });
        // Beliebige Antwort heisst: TLS hat funktioniert
        tlsStatus = "valid";
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Caddy ist noch dabei, ein Cert zu holen → ECONNREFUSED ist
        // unwahrscheinlich (Lumio-Caddy laeuft ja), eher Cert-Fehler
        // oder Connection-Reset.
        if (
          msg.includes("CERT_") ||
          msg.includes("certificate") ||
          msg.includes("self-signed") ||
          msg.includes("UNABLE_TO_VERIFY")
        ) {
          tlsStatus = "invalid";
          // Only certificate problems are named. Other connection errors
          // would tell which hosts and ports answer.
          tlsDetail = msg;
        } else {
          tlsStatus = "pending";
        }
      }
    }

    return {
      configured: true,
      domain,
      expectedIp,
      dns: {
        resolved: dnsResolved,
        cname: dnsCname,
        correct: dnsCorrect,
      },
      tls: {
        status: tlsStatus,
        detail: tlsDetail,
      },
    };
  });

  // -------------------------------------------------------------------------
  // POST /settings/watermark-image — Presigned URL für Upload anfordern
  // -------------------------------------------------------------------------
  app.post("/settings/watermark-image", async (req, reply) => {
    const s = req.requireAuth();
    if (s.user.role !== "owner" && s.user.role !== "admin") {
      return reply.status(403).send({ error: "forbidden" });
    }
    const body = initWatermarkUploadSchema.parse(req.body);

    // Deterministischer Key — überschreibt das bestehende, falls vorhanden.
    // Extension passend zum ContentType (sonst stimmt Content-Type beim
    // späteren GET nicht).
    const ext = body.contentType === "image/jpeg" ? "jpg" : "png";
    const key = `t/${req.tenantId}/watermark.${ext}`;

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
  });

  // -------------------------------------------------------------------------
  // POST /settings/watermark-image/complete
  // -------------------------------------------------------------------------
  app.post<{ Body: { key: string } }>(
    "/settings/watermark-image/complete",
    async (req, reply) => {
      const s = req.requireAuth();
      if (s.user.role !== "owner" && s.user.role !== "admin") {
        return reply.status(403).send({ error: "forbidden" });
      }
      const key = req.body?.key;
      if (typeof key !== "string") {
        return reply.status(400).send({ error: "bad_request" });
      }

      // Sicherheitscheck: der Key muss zum aktuellen Tenant gehören
      if (!key.startsWith(`t/${req.tenantId}/watermark.`)) {
        return reply.status(403).send({ error: "forbidden" });
      }

      // Wenn bereits ein anderer Watermark-Key existiert, alten löschen
      const tenant = await prisma.tenant.findUnique({
        where: { id: req.tenantId },
        select: { watermarkImageKey: true },
      });
      if (tenant?.watermarkImageKey && tenant.watermarkImageKey !== key) {
        await deleteObject(tenant.watermarkImageKey).catch(() => {});
      }

      await prisma.tenant.update({
        where: { id: req.tenantId },
        data: { watermarkImageKey: key },
      });
      return { ok: true, key };
    }
  );

  // -------------------------------------------------------------------------
  // DELETE /settings/watermark-image
  // -------------------------------------------------------------------------
  app.delete("/settings/watermark-image", async (req, reply) => {
    const s = req.requireAuth();
    if (s.user.role !== "owner" && s.user.role !== "admin") {
      return reply.status(403).send({ error: "forbidden" });
    }
    const tenant = await prisma.tenant.findUnique({
      where: { id: req.tenantId },
      select: { watermarkImageKey: true },
    });
    if (tenant?.watermarkImageKey) {
      await deleteObject(tenant.watermarkImageKey).catch(() => {});
    }
    await prisma.tenant.update({
      where: { id: req.tenantId },
      data: { watermarkImageKey: null },
    });
    return { ok: true };
  });
}
