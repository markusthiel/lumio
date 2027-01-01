/**
 * Lumio API — Server Entry Point
 *
 * Startet den Fastify-Server mit allen Plugins und Routen.
 */
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import sensible from "@fastify/sensible";

import { ZodError } from "zod";

import { config } from "./config.js";
import { errorStatus } from "./lib/public-error.js";
import { parseTrustProxy } from "./lib/trust-proxy.js";
import { registerRateLimit } from "./lib/rate-limit.js";
import { logger, loggerOptions } from "./logger.js";
import { bootstrap } from "./bootstrap.js";
import { warnIfPublishedAcmeDnsPassword } from "./services/acme-dns-check.js";
import { prisma } from "./db.js";

import authPlugin from "./plugins/auth.js";
import { registerHealthRoute } from "./routes/health.js";
import { registerTlsAskRoute } from "./routes/tls-ask.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerGalleryRoutes } from "./routes/galleries.js";
import { registerAccessRoutes } from "./routes/access.js";
import { registerCollectionLinkRoutes } from "./routes/collection-links.js";
import { registerFileRoutes } from "./routes/files.js";
import { registerProofingRoutes } from "./routes/proofing.js";
import {
  registerBillingRoutes,
  registerMarketingOptOutRoutes,
  registerStripeWebhookRoute,
} from "./routes/billing.js";
import { registerUnsubscribeRoute } from "./routes/unsubscribe.js";
import { registerSignupRoutes } from "./routes/signup.js";
import { registerCacheDefault } from "./plugins/cache-headers.js";
import { registerReadOnlyEnforcement } from "./plugins/read-only.js";
import { registerHlsRoutes } from "./routes/hls.js";
import { registerZipRoutes } from "./routes/zip.js";
import { registerSettingsRoutes } from "./routes/settings.js";
import { registerDpaRoutes } from "./routes/dpa.js";
import { registerMetaRoutes } from "./routes/meta.js";
import { registerExportRoutes } from "./routes/export.js";
import { registerBrandingRoutes } from "./routes/brandings.js";
import { registerAppearanceRoutes } from "./routes/appearance.js";
import { registerTemplateRoutes } from "./routes/templates.js";
import { registerAuditRoutes } from "./routes/audit.js";
import { registerTokenRoutes } from "./routes/tokens.js";
import { registerPluginRoutes } from "./routes/plugin.js";
import { registerWebhookRoutes } from "./routes/webhooks.js";
import { registerSearchRoutes } from "./routes/search.js";
import { registerTagRoutes } from "./routes/tags.js";
import { registerFileBrowseRoutes } from "./routes/files-browse.js";
import { registerCollectionRoutes } from "./routes/collections.js";
import { registerFolderRoutes } from "./routes/folders.js";
import { registerLandingPageRoutes } from "./routes/landing-pages.js";
import { registerLandingPagePublicRoutes } from "./routes/landing-pages-public.js";
import { registerCustomerRoutes } from "./routes/customers.js";
import { registerCustomerPortalRoutes } from "./routes/customer-portal.js";
import { registerUploadLinkRoutes } from "./routes/upload-links.js";
import { registerDuplicateRoutes } from "./routes/duplicates.js";
import { registerTenantExportRoutes } from "./routes/exports.js";
import { registerTeamRoutes } from "./routes/team.js";
import { registerAccountRoutes } from "./routes/account.js";
import { registerSupportRoutes } from "./routes/support.js";
import { registerSuperAuthRoutes } from "./routes/super-auth.js";
import { registerSuperTenantRoutes, registerSuperMarketingRoutes } from "./routes/super-tenants.js";
import { registerAnnouncementRoutes } from "./routes/announcements.js";
import { registerBroadcastRoutes } from "./routes/broadcasts.js";
import { registerPrintShopRoutes } from "./routes/print-shop.js";
import { registerPrintShopPublicRoutes } from "./routes/print-shop-public.js";
import { registerAnalyticsRoutes } from "./routes/analytics.js";
import { registerAutoTagRoutes } from "./routes/auto-tags.js";
import { registerWsRoutes } from "./routes/ws.js";
import { registerCspRoutes } from "./routes/csp.js";
import superAdminPlugin from "./plugins/super-admin.js";
import auditPlugin from "./plugins/audit.js";
import { startPeriodicSweeper, stopPeriodicSweeper } from "./services/sweeper.js";
import { startUploadFinalizer, stopUploadFinalizer } from "./services/upload-finalize.js";
import { registerRequestContext } from "./lib/request-context.js";
import { gracefulShutdown } from "./lib/graceful-shutdown.js";
import {
  startPrintOrderMailSweeper,
  stopPrintOrderMailSweeper,
} from "./services/print-mail-sweeper.js";
import {
  startStudioMailSweeper,
  stopStudioMailSweeper,
  studioMailSweepDone,
} from "./services/studio-mail-sweeper.js";
import { refreshInstanceSettings } from "./services/instance-settings.js";
import { closeQueue } from "./services/queue.js";

// The running server, set in start(). The shutdown handler closes it.
let runningServer: FastifyInstance | null = null;

// How long in-flight requests get on SIGTERM. Below the api service's
// stop_grace_period (30 s in docker-compose.yml), after which Docker kills.
const SHUTDOWN_TIMEOUT_MS = 25_000;

async function buildServer() {
  const app = Fastify({
    logger: loggerOptions,
    bodyLimit: 50 * 1024 * 1024,
    // Default true: every hop is trusted, as Lumio always did (#86).
    trustProxy: parseTrustProxy(config.LUMIO_API_TRUST_PROXY),
  });

  // Request-Kontext (AsyncLocalStorage) — muss VOR allen Routen hängen,
  // damit services/storage.ts den Browser-Host für presigned URLs kennt.
  registerRequestContext(app);

  // Core-Plugins
  await app.register(sensible);
  await app.register(cookie, { secret: config.SESSION_SECRET });

  // Stripe Webhook braucht raw Body für die Signatur-Validierung.
  // Wir registrieren einen Content-Type-Parser der den Body als
  // Buffer AUSSCHLIESSLICH für den /billing/webhook-Pfad mit-speichert.
  // Für alle anderen Routen läuft Fastify's Default-JSON-Parser weiter.
  //
  // Standard-JSON-Parser wird damit auch nicht ersetzt — wir nutzen
  // einen separaten Parser für "application/json" der den raw Body
  // als req.rawBody anhängt UND danach normal JSON-parsed.
  app.addContentTypeParser(
    "application/json",
    { parseAs: "buffer" },
    (req, body, done) => {
      try {
        const isWebhook =
          req.url === "/api/v1/billing/webhook" ||
          req.url.startsWith("/api/v1/billing/webhook?");
        if (isWebhook) {
          // raw Buffer für Signatur-Check vorhalten
          (req as { rawBody?: Buffer }).rawBody = body as Buffer;
        }
        // Normaler JSON-Parse für alle Routen
        const parsed = body.length ? JSON.parse(body.toString("utf8")) : null;
        done(null, parsed);
      } catch (err) {
        done(err as Error, undefined);
      }
    }
  );

  // CSP-Verstoss-Reports kommen mit Content-Type "application/csp-report"
  // (vom Browser via report-uri). Fastify kennt den Typ nicht und wuerde
  // sonst 415 antworten — wir parsen ihn wie JSON.
  app.addContentTypeParser(
    "application/csp-report",
    { parseAs: "string" },
    (_req, body, done) => {
      try {
        done(null, body ? JSON.parse(body as string) : null);
      } catch {
        // Kaputter Report: nicht hart fehlschlagen, leeres Objekt -> Route 204.
        done(null, {});
      }
    }
  );

  await app.register(cors, {
    origin: config.NODE_ENV === "production" ? config.PUBLIC_URL : true,
    credentials: true,
    // X-Lumio-Tenant ist ein Custom-Header für Multi-Tenant-Auflösung
    // (vor allem Mobile-App). Ohne explicit allow blockt CORS ihn im
    // Browser; native HTTP-Clients (Mobile) sind nicht betroffen, aber
    // wir erlauben ihn einheitlich.
    allowedHeaders: ["Content-Type", "Authorization", "X-Lumio-Tenant"],
  });
  await registerRateLimit(app);

  // Lumio-Plugins
  await app.register(authPlugin);
  await app.register(superAdminPlugin);
  await app.register(auditPlugin);

  // Error handler.
  //
  // ORDER MATTERS, and it is the reason this sits above the route
  // registrations rather than below them. A Fastify error handler is
  // inherited by child contexts that are created AFTER it is set. This was
  // previously registered below the /api/v1 register() call, so that scope —
  // which is every API route — never inherited it and fell through to
  // Fastify's default handler instead. Nothing in here ran for an API
  // request, including the err.validation branch.
  app.setErrorHandler((err, _req, reply) => {
    // Zod throws on schema.parse(). A ZodError carries neither
    // err.validation (that is Fastify's own schema validation) nor a
    // statusCode, so without this branch it reaches the catch-all below and
    // a caller's typo is reported as a server fault. Worse, the default
    // handler put the raw issue array in the response message.
    if (err instanceof ZodError) {
      return reply.status(400).send({
        error: "validation_failed",
        message: "request validation failed",
        // Flattened deliberately: the raw ZodIssue carries internals that a
        // caller has no use for, and the shape changes between zod versions.
        details: err.issues.map((issue) => ({
          path: issue.path.join("."),
          code: issue.code,
          message: issue.message,
        })),
      });
    }

    app.log.error({ err }, "request failed");
    if (err.validation) {
      return reply.status(400).send({
        error: "validation_failed",
        message: err.message,
        details: err.validation,
      });
    }
    const status = errorStatus(err);
    return reply.status(status).send({
      error: status >= 500 ? "internal_error" : err.name,
      message: status >= 500 ? "Internal server error" : err.message,
    });
  });

  // Routen
  await registerHealthRoute(app);
  await registerTlsAskRoute(app);
  await app.register(
    async (api) => {
      // Read-only-Enforcement-Hook — greift für alle Schreibmethoden
      // im /api/v1-Scope wenn der Tenant in read-only ist. Muss VOR
      // den Routen registriert werden damit der preHandler bei allen
      // greift. Auth + Billing-Endpoints stehen in der Allowlist
      // (siehe plugins/read-only.ts).
      registerReadOnlyEnforcement(api);
      // Responses without a Cache-Control header are not for caches.
      registerCacheDefault(api);

      await registerAuthRoutes(api);
      await registerGalleryRoutes(api);
      await registerAccessRoutes(api);
      await registerFileRoutes(api);
      await registerProofingRoutes(api);
      await registerHlsRoutes(api);
      await registerZipRoutes(api);
      await registerSettingsRoutes(api);
      await registerMetaRoutes(api);
      await registerExportRoutes(api);
      await registerBrandingRoutes(api);
      await registerAppearanceRoutes(api);
      await registerTemplateRoutes(api);
      await registerAuditRoutes(api);
      await registerTokenRoutes(api);
      await registerPluginRoutes(api);
      await registerWebhookRoutes(api);
      await registerSearchRoutes(api);
      await registerTagRoutes(api);
      await registerFileBrowseRoutes(api);
      await registerCollectionLinkRoutes(api);
      await registerCollectionRoutes(api);
      await registerFolderRoutes(api);
      // Landing pages (studio side): owner/admin, behind the landing_pages flag.
      await registerLandingPageRoutes(api);
      // ... and public side (no login): /p, /p/:slug, unlock, covers.
      await registerLandingPagePublicRoutes(api);
      // Customer accounts (#100): studio side (owner/admin) and the portal
      // /c/* with magic-link login (no studio login, tenant from the host).
      await registerCustomerRoutes(api);
      await registerCustomerPortalRoutes(api);
      await registerUploadLinkRoutes(api);
      await registerDuplicateRoutes(api);
      await registerTenantExportRoutes(api);
      await registerTeamRoutes(api);
      await registerAccountRoutes(api);
      // Nur im SaaS-Betrieb: eine selbstgehostete Instanz hat keinen
      // Support, den dieses Formular erreichen koennte.
      if (config.BILLING_ENABLED) {
        await registerSupportRoutes(api);
      }
      await registerSuperAuthRoutes(api);
      // Super-Admin-Tenant-Routes haben einen internen preHandler-Guard,
      // sind aber bewusst eingekapselt damit ihr Guard nicht auf andere
      // Routes des selben Scopes wirkt.
      await api.register(registerSuperTenantRoutes);
      await api.register(registerSuperMarketingRoutes);
      // Announcement-Routes: GET /announcements/active ist public, der
      // Rest ist Super-Admin (Guard innerhalb der Funktion via
      // requireSuperAdmin).
      await registerAnnouncementRoutes(api);
      // Broadcast-Routes: GET /broadcasts/unsubscribe ist public, der
      // Rest ist Super-Admin.
      await registerBroadcastRoutes(api);
      // Studio-Print-Shop-Routes: pruefen alle intern den Feature-Flag.
      // Wenn aus: 404. Damit ist 'komplett deaktivierbar' eingehalten.
      await registerPrintShopRoutes(api);
      // Public-Print-Shop-Routes (Endkunden in der Galerie)
      await registerPrintShopPublicRoutes(api);
      // Analytics-Routes — auch alle Feature-Flag-gated (advanced_analytics)
      await registerAnalyticsRoutes(api);
      // Auto-Tag-Routes — Feature-Flag-gated (ai_tagging)
      await registerAutoTagRoutes(api);
      await registerCspRoutes(api);
      // Also without BILLING_ENABLED: print shop payments need it.
      await registerStripeWebhookRoute(api);
      if (config.BILLING_ENABLED) {
        await registerBillingRoutes(api);
        // AVV (Art. 28 DSGVO) ist das Vertragswerk zwischen Studio und
        // UNS als Auftragsverarbeiter — existiert nur in der SaaS.
        // Self-hosted ist der Betreiber selbst Verantwortlicher, ein
        // AVV mit uns wäre gegenstandslos.
        await registerDpaRoutes(api);
        await registerSignupRoutes(api);
        await registerMarketingOptOutRoutes(api);
      }
      // Öffentlich (kein Auth, kein BILLING_ENABLED-Gate — Token-Route
      // muss auch nach Billing-Deaktivierung erreichbar sein damit
      // bereits versendete Links nicht ins Leere laufen).
      await registerUnsubscribeRoute(api);
    },
    { prefix: "/api/v1" }
  );

  // WebSocket-Routen — bewusst OHNE /api/v1-Prefix, damit der Caddy-
  // Block /ws/* (siehe infra/caddy/Caddyfile) direkt durchroutet ohne
  // Path-Rewrite.
  await registerWsRoutes(app);

  return app;
}

async function start() {
  // 1. DB-Connection prüfen
  try {
    await prisma.$queryRaw`SELECT 1`;
    logger.info("database connection ok");
  } catch (err) {
    logger.error({ err }, "database connection failed — aborting start");
    process.exit(1);
  }

  // 2. Bootstrap (Default-Tenant, Plans seeden)
  await bootstrap();

  // 3. Server hochfahren
  const app = await buildServer();
  runningServer = app;
  try {
    // Fusszeilen-Einstellung einmal in den Cache holen. renderMailLayout()
    // liest sie synchron, siehe services/instance-settings.ts.
    await refreshInstanceSettings();

    await app.listen({
      port: Number(process.env.PORT ?? 3001),
      host: "0.0.0.0",
    });
    app.log.info(
      { mode: config.DEPLOYMENT_MODE, billing: config.BILLING_ENABLED },
      "Lumio API ready"
    );
    // Periodischer Cleanup-Sweeper. Triggert Worker-Job alle 6h fuer
    // abgelaufene Tenant-Exports. Idempotent — mehrere API-Instances
    // gleichzeitig sind harmlos.
    startPeriodicSweeper();
    startPrintOrderMailSweeper();
    // In the background: only writes a warning to the log.
    void warnIfPublishedAcmeDnsPassword();
    startUploadFinalizer();
    startStudioMailSweeper();
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

// Graceful shutdown on Docker's SIGTERM, see lib/graceful-shutdown.ts.
// `once`: a second Ctrl+C falls back to Node's default and exits at once.
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.once(sig, () => {
    void gracefulShutdown({
      signal: sig,
      server: runningServer,
      stopTimers: () => {
        stopPeriodicSweeper();
        stopPrintOrderMailSweeper();
        stopUploadFinalizer();
        stopStudioMailSweeper();
      },
      closeConnections: [studioMailSweepDone, closeQueue, () => prisma.$disconnect()],
      timeoutMs: SHUTDOWN_TIMEOUT_MS,
      log: logger,
      exit: (code) => process.exit(code),
    });
  });
}

start();
