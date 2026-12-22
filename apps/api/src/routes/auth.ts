/**
 * Lumio API — Authentication Routes
 *
 *   POST   /auth/login         — E-Mail + Passwort. Liefert entweder eine
 *                                 Session ODER {requiresTotp, challenge}
 *                                 wenn 2FA aktiv ist.
 *   POST   /auth/login/totp    — Challenge + TOTP-Code → finale Session
 *   POST   /auth/logout        — Session löschen
 *   GET    /auth/me            — aktueller User
 *
 *   POST   /auth/totp/setup    — startet 2FA-Einrichtung (QR-Code)
 *   POST   /auth/totp/activate — verifiziert ersten Token, liefert Backup-Codes
 *   POST   /auth/totp/disable  — 2FA ausschalten (bestätigt mit aktuellem Token)
 *
 * Galerie-Zugang (Kunden-Seite) läuft separat über Tokens, siehe galleries.ts.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Prisma } from "@prisma/client";
import { z } from "zod";

import { prisma } from "../db.js";
import { config } from "../config.js";
import {
  createSession,
  deleteSession,
  hashPassword,
  verifyPassword,
} from "../services/auth.js";
import { billingSuspendedTenantOfHost, SESSION_COOKIE } from "../plugins/auth.js";
import {
  claimSetupToken,
  lookupSetupToken,
  createSetupTokenIf,
  lockUser,
  revokeOpenTokens,
  buildResetUrl,
  claimCheckoutLogin,
} from "../services/setupToken.js";
import { sendMail, tmplPasswordReset,
  tmplImpersonationNotice,
} from "../services/mail.js";
import {
  isSuspendedByBilling,
  isTenantOperational,
  maySignInWhere,
  signInAccess,
  tenantDisplayName,
} from "../services/tenant.js";
import {
  challengeMatchesPassword,
  createLoginChallenge,
  verifyLoginChallenge,
} from "../services/loginChallenge.js";
import {
  setupTotp,
  activateTotp,
  disableTotp,
  verifyTotpForUser,
  backupCodeCount,
} from "../services/totp.js";
import {
  startRegistration as webauthnStartRegistration,
  finishRegistration as webauthnFinishRegistration,
  startAuthentication as webauthnStartAuthentication,
  finishAuthentication as webauthnFinishAuthentication,
  listCredentials as webauthnListCredentials,
  deleteCredential as webauthnDeleteCredential,
} from "../services/webauthn.js";
import {
  clearSecondFactorAttempts,
  reserveSecondFactorAttempt,
} from "../services/second-factor-limit.js";
import { replySecondFactorThrottled } from "../lib/second-factor-throttled.js";
import { logEvent } from "../services/audit.js";
import { notifyTeamMemberJoined } from "../services/notifier.js";
import { getEffectiveFlags } from "../services/feature-flags.js";
import { getStripe } from "../services/stripe-client.js";
import { presignTenantAsset, resolveTenantBranding } from "../services/branding.js";
import { userMailLocale, normalizeLocale} from "../services/mail-i18n.js";

const loginSchema = z.object({
  email: z.string().email().toLowerCase(),
  password: z.string().min(1).max(1000),
  // Optionale explizite Tenant-Wahl (Slug) — kommt aus dem Tenant-Picker
  // wenn eine Email in mehreren Studios existiert. Beim ersten Login-
  // Versuch leer; nach Picker-Auswahl schickt das Frontend den gewählten
  // Slug mit.
  tenant: z.string().max(40).optional(),
});

const loginTotpSchema = z.object({
  challenge: z.string().min(1),
  token: z.string().min(1).max(32),
});

const activateTotpSchema = z.object({
  token: z.string().min(6).max(10),
});

const disableTotpSchema = z.object({
  token: z.string().min(6).max(32),
});

// Pre-computed Argon2id-Hash für ein Dummy-Passwort.
// Wird verwendet, wenn der User nicht existiert, damit `argon2.verify`
// immer in vergleichbarer Zeit läuft (gegen User-Enumeration via Timing).
const DUMMY_HASH =
  "$argon2id$v=19$m=19456,t=2,p=1$YWFhYWFhYWFhYWFhYWFhYQ$Z9p7n5LcVCwQk6JNQK6Bs3i3qZKgkV2y8ksv9HzC3xc";

// secure dynamisch nach tatsächlichem Protokoll (X-Forwarded-Proto via
// trustProxy) statt NODE_ENV: Über https bleibt das Cookie Secure wie
// bisher; bei reinem http-Zugriff (Quick Start über Server-IP ohne TLS)
// würde ein Secure-Cookie vom Browser verworfen und der Login wäre
// sofort wieder weg. Gleiches Muster wie bei den übrigen Cookies
// (Impersonate, Super-Admin).
const cookieOpts = (maxAgeDays: number, req: FastifyRequest) => ({
  path: "/",
  httpOnly: true,
  sameSite: "lax" as const,
  secure: req.protocol === "https",
  maxAge: maxAgeDays * 24 * 60 * 60,
});

/** How long after its creation a signup Checkout Session may still log in
 *  (POST /auth/checkout-login). Stripe redirects to the success_url right
 *  after the checkout is completed; an hour leaves room for filling in the
 *  checkout form, and after it the owner simply logs in with the password
 *  they chose at signup. */
const CHECKOUT_LOGIN_MAX_AGE_S = 60 * 60;

export async function registerAuthRoutes(app: FastifyInstance) {
  // -------------------------------------------------------------------------
  // POST /auth/login
  // -------------------------------------------------------------------------
  app.post(
    "/auth/login",
    {
      config: {
        rateLimit: { max: 20, timeWindow: "1 minute" },
      },
    },
    async (req, reply) => {
      const body = loginSchema.parse(req.body);

      // Tenant-Resolution: primär aus req.tenantId (Cookie / X-Lumio-Tenant /
      // Custom-Domain / Subdomain — siehe plugins/auth.ts). Fallback-Kette
      // für den Apex-Login (Multi-Mode ohne Wildcard/Subdomain):
      //   a) Explizite Tenant-Wahl aus dem Picker (body.tenant = Slug)
      //   b) Email-Lookup: eindeutig → nehmen, mehrdeutig → Picker zeigen
      // On the host of a studio billing suspended, only that studio counts:
      // the lookup by address below could sign in to another one.
      let tenantId = req.tenantId || (await billingSuspendedTenantOfHost(req));

      // (a) Explizite Wahl aus dem Picker-Flow
      if (!tenantId && body.tenant) {
        const chosen = await prisma.tenant.findUnique({
          where: { slug: body.tenant },
          select: { id: true, status: true, billingSuspendedAt: true },
        });
        // Whether this user may sign in there is checked below.
        if (chosen && (isTenantOperational(chosen.status) || isSuspendedByBilling(chosen))) {
          tenantId = chosen.id;
        }
      }

      // (b) Email-basierter Lookup
      if (!tenantId) {
        const candidates = await prisma.user.findMany({
          where: {
            email: body.email,
            status: "active",
            ...maySignInWhere(),
          },
          select: {
            tenantId: true,
            passwordHash: true,
            tenant: { select: { slug: true, name: true, displayName: true } },
          },
          orderBy: { createdAt: "asc" },
        });

        if (candidates.length === 1) {
          tenantId = candidates[0].tenantId;
        } else if (candidates.length > 1) {
          // Mehrdeutig: dieselbe Email existiert in mehreren Studios.
          // Wir zeigen NICHT einfach die Tenant-Liste (Enumeration +
          // Privacy) — stattdessen prüfen wir das Passwort gegen jeden
          // Kandidaten und zeigen nur die, in denen das Passwort wirklich
          // stimmt. Der User muss also schon ein gültiges Login haben,
          // um die Liste zu sehen.
          const valid: typeof candidates = [];
          for (const c of candidates) {
            if (await verifyPassword(c.passwordHash, body.password)) {
              valid.push(c);
            }
          }
          if (valid.length === 1) {
            tenantId = valid[0].tenantId;
          } else if (valid.length > 1) {
            // Echter Picker nötig. 2FA-Flow kommt erst NACH der Auswahl
            // (zweiter Login-Request mit body.tenant gesetzt).
            return reply.status(200).send({
              requiresTenantSelection: true,
              tenants: valid.map((c) => ({
                slug: c.tenant.slug,
                name: c.tenant.displayName ?? c.tenant.name,
              })),
            });
          }
          // valid.length === 0 → fällt unten in den constant-time-Fail
        }
      }

      // Constant-Time-Defense gegen Email-Enumeration: wenn weiterhin kein
      // Tenant aufgelöst werden konnte, lassen wir trotzdem verifyPassword
      // gegen den DUMMY_HASH laufen, damit die Antwortzeit identisch zur
      // "User existiert, falsches Passwort"-Antwort bleibt.
      if (!tenantId) {
        await verifyPassword(DUMMY_HASH, body.password);
        return reply.status(401).send({
          error: "invalid_credentials",
          message: "Invalid email or password",
        });
      }

      const user = await prisma.user.findUnique({
        where: {
          tenantId_email: { tenantId, email: body.email },
        },
        include: { tenant: { select: { status: true, billingSuspendedAt: true } } },
      });

      const validPwd = user
        ? await verifyPassword(user.passwordHash, body.password)
        : await verifyPassword(DUMMY_HASH, body.password);

      // Login nur erfolgreich wenn:
      //   - User existiert + Status active
      //   - Passwort korrekt
      //   - Tenant aktiv ODER 'pending_deletion' (= Self-Service-Loeschung
      //     in Karenzphase: Owner muss noch einloggen koennen, um die
      //     Loeschung zurueckzunehmen oder Daten zu exportieren. Schreib-
      //     vorgaenge sind dann via read-only-Plugin gesperrt)
      //     ODER vom Billing gesperrt und der User ist Owner: that session
      //     only reaches the billing page (plugins/billing-only.ts)
      // Bei suspended/archived behandeln wir das wie disabled — keine extra
      // Fehlermeldung, damit man von außen Tenant-Status nicht enumerieren
      // kann. Ein Super-Admin sieht ja sowieso direkt was los ist.
      const tenantLoginAllowed =
        !!user && signInAccess(user.role, user.tenant) !== "none";
      if (!user || user.status !== "active" || !validPwd || !tenantLoginAllowed) {
        await logEvent({
          tenantId,
          actorType: "user",
          actorId: user?.id ?? null,
          action: "auth.login.failed",
          ipAddress: req.ip,
          payload: {
            email: body.email,
            reason: !user
              ? "no_user"
              : user.status !== "active"
              ? "user_inactive"
              : !tenantLoginAllowed
              ? "tenant_inactive"
              : "bad_password",
          },
        });
        return reply.status(401).send({
          error: "invalid_credentials",
          message: "Invalid email or password",
        });
      }

      // 2FA-Zweig — User kann TOTP oder WebAuthn oder beides aktiv haben.
      // Wir signalisieren beide Optionen; das Frontend zeigt, was verfügbar
      // ist, und der User wählt aus.
      const passkeyCount = await prisma.webauthnCredential.count({
        where: { userId: user.id },
      });
      const has2fa = user.totpEnabled || passkeyCount > 0;
      if (has2fa) {
        const challenge = createLoginChallenge({
          userId: user.id,
          passwordHash: user.passwordHash,
          ipAddress: req.ip,
          userAgent: req.headers["user-agent"] ?? null,
        });
        return {
          requiresTotp: user.totpEnabled,
          requiresWebauthn: passkeyCount > 0,
          challenge,
        };
      }

      const created = await createSession({
        userId: user.id,
        passwordHash: user.passwordHash,
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"] ?? null,
      });
      // Password changed or account disabled since the check above.
      if (!created) {
        return reply.status(401).send({
          error: "invalid_credentials",
          message: "Invalid email or password",
        });
      }

      reply.setCookie(SESSION_COOKIE, created.token, cookieOpts(30, req));

      await logEvent({
        tenantId,
        actorType: "user",
        actorId: user.id,
        action: "auth.login",
        ipAddress: req.ip,
      });

      return {
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
        },
        ...(created.billingOnly ? { billingOnly: true } : {}),
      };
    }
  );

  // -------------------------------------------------------------------------
  // POST /auth/login/totp
  // -------------------------------------------------------------------------
  app.post(
    "/auth/login/totp",
    {
      config: {
        rateLimit: { max: 20, timeWindow: "1 minute" },
      },
    },
    async (req, reply) => {
      const body = loginTotpSchema.parse(req.body);

      const claims = verifyLoginChallenge(body.challenge, {
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"] ?? null,
      });
      if (!claims) {
        return reply
          .status(401)
          .send({ error: "invalid_challenge", message: "Bitte erneut anmelden." });
      }

      const user = await prisma.user.findUnique({
        where: { id: claims.uid },
        include: { tenant: { select: { status: true, billingSuspendedAt: true } } },
      });
      // Login waehrend pending_deletion erlaubt — siehe Begruendung
      // im POST /auth/login oben.
      if (
        !user ||
        user.status !== "active" ||
        signInAccess(user.role, user.tenant) === "none" ||
        // The password was changed after it was checked in step 1.
        !challengeMatchesPassword(claims, user.passwordHash)
      ) {
        return reply.status(401).send({ error: "invalid_credentials" });
      }

      // Per account, on top of the per-address route limit above.
      const wait = await reserveSecondFactorAttempt("user-login", claims.uid);
      if (wait > 0) return replySecondFactorThrottled(reply, wait);

      const ok = await verifyTotpForUser(claims.uid, body.token);
      if (!ok) {
        await logEvent({
          tenantId: req.tenantId,
          actorType: "user",
          actorId: claims.uid,
          action: "auth.login.totp.failed",
          ipAddress: req.ip,
        });
        return reply
          .status(401)
          .send({ error: "invalid_token", message: "Code nicht korrekt." });
      }
      await clearSecondFactorAttempts("user-login", claims.uid);

      const created = await createSession({
        userId: user.id,
        passwordHash: user.passwordHash,
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"] ?? null,
      });
      if (!created) {
        return reply.status(401).send({ error: "invalid_credentials" });
      }

      reply.setCookie(SESSION_COOKIE, created.token, cookieOpts(30, req));

      await logEvent({
        tenantId: user.tenantId,
        actorType: "user",
        actorId: user.id,
        action: "auth.login.totp",
        ipAddress: req.ip,
      });

      return {
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
        },
        ...(created.billingOnly ? { billingOnly: true } : {}),
      };
    }
  );

  // -------------------------------------------------------------------------
  // POST /auth/totp/setup
  // -------------------------------------------------------------------------
  app.post("/auth/totp/setup", async (req, reply) => {
    const s = req.requireNotImpersonated();
    try {
      const result = await setupTotp(s.user.id);
      // secret NICHT zurückgeben — der QR-Code enthält ihn schon und das
      // Frontend braucht ihn nicht im Klartext.
      return {
        qrDataUrl: result.qrDataUrl,
        otpauthUri: result.otpauthUri,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "error";
      return reply.status(400).send({ error: msg });
    }
  });

  // -------------------------------------------------------------------------
  // POST /auth/totp/activate
  // -------------------------------------------------------------------------
  app.post("/auth/totp/activate", async (req, reply) => {
    const s = req.requireNotImpersonated();
    const body = activateTotpSchema.parse(req.body);
    try {
      const { backupCodes } = await activateTotp(s.user.id, body.token);
      return { backupCodes };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "error";
      const status = msg === "invalid_token" ? 401 : 400;
      return reply.status(status).send({ error: msg });
    }
  });

  // -------------------------------------------------------------------------
  // POST /auth/totp/disable
  // -------------------------------------------------------------------------
  app.post("/auth/totp/disable", async (req, reply) => {
    const s = req.requireNotImpersonated();
    const body = disableTotpSchema.parse(req.body);
    const wait = await reserveSecondFactorAttempt("user-disable", s.user.id);
    if (wait > 0) return replySecondFactorThrottled(reply, wait);
    const ok = await disableTotp(s.user.id, body.token);
    if (!ok) {
      return reply.status(401).send({ error: "invalid_token" });
    }
    await clearSecondFactorAttempts("user-disable", s.user.id);
    return { ok: true };
  });

  // -------------------------------------------------------------------------
  // WebAuthn / Passkeys
  // -------------------------------------------------------------------------
  // Vier Endpoints für die zwei Lifecycles:
  //   Registration (eingeloggter User fügt Passkey hinzu):
  //     POST /auth/webauthn/register/start
  //     POST /auth/webauthn/register/finish
  //   Authentication (Login mit Passkey nach Passwort):
  //     POST /auth/webauthn/login/start
  //     POST /auth/webauthn/login/finish
  //
  //   GET    /auth/webauthn          — Liste der eigenen Credentials
  //   DELETE /auth/webauthn/:id      — Credential entfernen
  //
  // Registering or removing a passkey and every TOTP route use
  // requireNotImpersonated(): a second factor set up by an impersonating
  // super admin would outlive the one-hour support session.

  app.post("/auth/webauthn/register/start", async (req, reply) => {
    const s = req.requireNotImpersonated();
    try {
      const options = await webauthnStartRegistration(s.user.id);
      return { options };
    } catch (err) {
      app.log.warn({ err }, "webauthn register start failed");
      return reply.status(500).send({ error: "register_failed" });
    }
  });

  const webauthnRegisterFinishSchema = z.object({
    response: z.any(),
    label: z.string().min(1).max(100),
  });

  app.post("/auth/webauthn/register/finish", async (req, reply) => {
    const s = req.requireNotImpersonated();
    const body = webauthnRegisterFinishSchema.parse(req.body);
    const result = await webauthnFinishRegistration({
      userId: s.user.id,
      response: body.response,
      label: body.label,
    });
    if (!result.ok) {
      return reply.status(400).send({ error: result.reason ?? "register_failed" });
    }
    await logEvent({
      tenantId: req.tenantId,
      actorType: "user",
      actorId: s.user.id,
      action: "auth.webauthn.register",
      targetType: "webauthn_credential",
      targetId: result.credentialId,
      payload: { label: body.label },
      ipAddress: req.ip,
    });
    return { ok: true, credentialId: result.credentialId };
  });

  const webauthnLoginStartSchema = z.object({
    challenge: z.string().min(1),
  });

  app.post("/auth/webauthn/login/start", async (req, reply) => {
    const body = webauthnLoginStartSchema.parse(req.body);
    const claims = verifyLoginChallenge(body.challenge, {
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"] ?? null,
    });
    if (!claims) {
      return reply
        .status(401)
        .send({ error: "invalid_challenge", message: "Bitte erneut anmelden." });
    }
    try {
      const { options, challengeId } = await webauthnStartAuthentication(claims.uid);
      return { options, challengeId };
    } catch (err) {
      app.log.warn({ err }, "webauthn login start failed");
      return reply.status(400).send({ error: "no_credentials" });
    }
  });

  const webauthnLoginFinishSchema = z.object({
    challenge: z.string().min(1),
    challengeId: z.string().min(1),
    response: z.any(),
  });

  app.post(
    "/auth/webauthn/login/finish",
    {
      config: {
        rateLimit: { max: 20, timeWindow: "1 minute" },
      },
    },
    async (req, reply) => {
      const body = webauthnLoginFinishSchema.parse(req.body);
      // Login-Challenge nochmal prüfen, damit nicht jemand die Passwort-
      // Phase mit einer fremden Challenge überspringt
      const claims = verifyLoginChallenge(body.challenge, {
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"] ?? null,
      });
      if (!claims) {
        return reply.status(401).send({ error: "invalid_challenge" });
      }

      const user = await prisma.user.findUnique({
        where: { id: claims.uid },
        include: { tenant: { select: { status: true, billingSuspendedAt: true } } },
      });
      // pending_deletion erlauben — siehe Begruendung im POST /auth/login
      if (
        !user ||
        user.status !== "active" ||
        signInAccess(user.role, user.tenant) === "none" ||
        // The password was changed after it was checked in step 1.
        !challengeMatchesPassword(claims, user.passwordHash)
      ) {
        return reply.status(401).send({ error: "invalid_credentials" });
      }

      const result = await webauthnFinishAuthentication({
        challengeId: body.challengeId,
        response: body.response,
      });
      if (!result.ok || result.userId !== claims.uid) {
        await logEvent({
          tenantId: req.tenantId,
          actorType: "user",
          actorId: claims.uid,
          action: "auth.webauthn.login.failed",
          ipAddress: req.ip,
          payload: { reason: result.reason },
        });
        return reply
          .status(401)
          .send({ error: "verification_failed", reason: result.reason });
      }

      const created = await createSession({
        userId: user.id,
        passwordHash: user.passwordHash,
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"] ?? null,
      });
      if (!created) {
        return reply.status(401).send({ error: "invalid_credentials" });
      }
      reply.setCookie(SESSION_COOKIE, created.token, cookieOpts(30, req));

      await logEvent({
        tenantId: user.tenantId,
        actorType: "user",
        actorId: user.id,
        action: "auth.webauthn.login",
        ipAddress: req.ip,
      });

      return {
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
        },
        ...(created.billingOnly ? { billingOnly: true } : {}),
      };
    }
  );

  app.get("/auth/webauthn", async (req) => {
    const s = req.requireAuth();
    const credentials = await webauthnListCredentials(s.user.id);
    return { credentials };
  });

  // Takes away a second factor, so a session alone is not enough. The
  // password and not a code: with only a passkey set up, a stolen session
  // could enrol TOTP or a passkey of its own and confirm with that.
  const deletePasskeySchema = z.object({
    currentPassword: z.string().min(1).max(500),
  });

  app.delete<{ Params: { id: string } }>(
    "/auth/webauthn/:id",
    {
      config: { rateLimit: { max: 10, timeWindow: "5 minutes" } },
    },
    async (req, reply) => {
      const s = req.requireNotImpersonated();
      const body = deletePasskeySchema.parse(req.body);
      const u = await prisma.user.findUnique({
        where: { id: s.user.id },
        select: { passwordHash: true },
      });
      if (!u || !(await verifyPassword(u.passwordHash, body.currentPassword))) {
        return reply.status(401).send({
          error: "wrong_current_password",
          message: "The current password is not correct.",
        });
      }
      const ok = await webauthnDeleteCredential(s.user.id, req.params.id);
      if (!ok) return reply.status(404).send({ error: "not_found" });
      await logEvent({
        tenantId: req.tenantId,
        actorType: "user",
        actorId: s.user.id,
        action: "auth.webauthn.delete",
        targetType: "webauthn_credential",
        targetId: req.params.id,
        ipAddress: req.ip,
      });
      return { ok: true };
    }
  );

  // -------------------------------------------------------------------------
  // POST /auth/logout
  // -------------------------------------------------------------------------
  app.post("/auth/logout", async (req, reply) => {
    const token = req.cookies?.[SESSION_COOKIE];
    if (token) await deleteSession(token);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    if (req.session) {
      await logEvent({
        tenantId: req.session.user.tenantId,
        actorType: "user",
        actorId: req.session.user.id,
        action: "auth.logout",
        ipAddress: req.ip,
      });
    }
    return { ok: true };
  });

  // -------------------------------------------------------------------------
  // GET /auth/tenant-context — Tenant-Info ohne Login
  // -------------------------------------------------------------------------
  // Liefert minimale Tenant-Daten (Name + Slug + Status) basierend auf
  // dem aufgelösten Tenant (Custom-Domain, Subdomain oder Header).
  // Zusätzlich das Default-Branding des Tenants (logo, Farben,
  // Begrüssungstext, Background-Bild), sodass die Login-Page das
  // Studio-Look-and-Feel rendern kann bevor der User eingeloggt ist.
  //
  // Sicherheitsabwägung: gibt's Privacy-Probleme wenn jemand ungefragt
  // den Tenant-Namen sieht? Nein — die Subdomain selbst macht die
  // Existenz schon publik, und der Tenant-Name ist auch sonst auf
  // Customer-Galerien sichtbar. Sensitive Felder (User-Liste, Galerien)
  // bleiben strict auth-gated.
  //
  // Wenn kein Tenant aufgelöst werden konnte (Apex-Domain im
  // multi-Mode ohne Header), antworten wir mit {tenant: null} —
  // das Frontend entscheidet dann.
  app.get("/auth/tenant-context", async (req) => {
    // A studio that billing suspended is no tenant for any other route, but
    // its owner needs the sign-in form on the studio's own host.
    const tenantId = req.tenantId || (await billingSuspendedTenantOfHost(req));
    if (!tenantId) {
      return { tenant: null, branding: null, login: null };
    }
    const row = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        name: true,
        displayName: true,
        slug: true,
        status: true,
        billingSuspendedAt: true,
        // Login-Erscheinungsbild (tenant-weit, entkoppelt vom Branding)
        loginLogoKey: true,
        loginBackgroundKey: true,
        loginGreeting: true,
        loginAccentColor: true,
        loginLayout: true,
        loginOverlayColor: true,
        loginOverlayBlur: true,
      },
    });
    if (!row) {
      return { tenant: null, branding: null, login: null };
    }
    // 'name' in der API-Response ist der OEFFENTLICHE Name. Der
    // interne Verwaltungsname (row.name) ist hier nicht relevant —
    // tenant-context wird nur fuer den Login + andere Public-
    // Kontexte gebraucht. So muss das Frontend nicht selbst die
    // Fallback-Logik abbilden.
    const tenant = {
      id: row.id,
      name: tenantDisplayName(row),
      slug: row.slug,
      // Visitors must not learn that the studio did not pay. Its owner reads
      // it on the billing page after signing in.
      status: isSuspendedByBilling(row)
        ? "active"
        : (row.status as "active" | "suspended" | "archived"),
    };
    const branding = await resolveTenantBranding(tenant.id);
    // Only the tenant's own storage keys; a stored URL or foreign key is
    // treated as no asset (lib/tenant-asset-key.ts).
    const signLogin = (key: string | null) => presignTenantAsset(row.id, key, 3600);
    const [loginLogoUrl, loginBackgroundUrl] = await Promise.all([
      signLogin(row.loginLogoKey),
      signLogin(row.loginBackgroundKey),
    ]);
    const login = {
      logoUrl: loginLogoUrl,
      backgroundUrl: loginBackgroundUrl,
      greeting: row.loginGreeting,
      accentColor: row.loginAccentColor,
      layout:
        (row.loginLayout as
          | "minimal"
          | "splash"
          | "side_by_side"
          | "centered"
          | null) ?? "centered",
      overlayColor: row.loginOverlayColor,
      overlayBlur: row.loginOverlayBlur,
    };
    return { tenant, branding, login };
  });

  // -------------------------------------------------------------------------
  // GET /auth/me
  // -------------------------------------------------------------------------
  app.get("/auth/me", async (req, reply) => {
    if (!req.session) {
      return reply.status(401).send({ error: "unauthenticated" });
    }
    const { user, isImpersonated, session } = req.session;
    const remainingBackup = user.totpEnabled
      ? await backupCodeCount(user.id)
      : 0;
    const tenantRow = await prisma.tenant.findUnique({
      where: { id: user.tenantId },
      select: {
        id: true,
        name: true,
        slug: true,
        status: true,
        archiveScheduledAt: true,
        // Studio-Erscheinungsbild (tenant-weit, entkoppelt vom Galerie-
        // Branding). Faerbt und bebildert das Studio-Backend.
        studioAccentColor: true,
        studioTheme: true,
        studioLogoKey: true,
        studioLogoLightKey: true,
        studioFaviconKey: true,
      },
    });
    const tenant = tenantRow
      ? {
          id: tenantRow.id,
          name: tenantRow.name,
          slug: tenantRow.slug,
          status: tenantRow.status,
          archiveScheduledAt: tenantRow.archiveScheduledAt,
        }
      : null;
    // Only the tenant's own storage keys; a stored URL or foreign key is
    // treated as no asset (lib/tenant-asset-key.ts).
    const signAsset = async (key: string | null | undefined) =>
      tenantRow ? presignTenantAsset(tenantRow.id, key, 3600) : null;
    const [studioLogoUrl, studioLogoLightUrl, studioFaviconUrl] =
      await Promise.all([
        signAsset(tenantRow?.studioLogoKey),
        signAsset(tenantRow?.studioLogoLightKey),
        // Favicon des Studios — gilt auch im Backend-Tab, nicht nur in
        // Kundengalerien.
        signAsset(tenantRow?.studioFaviconKey),
      ]);
    const studioAccent = tenantRow?.studioAccentColor ?? null;
    const studioTheme =
      (tenantRow?.studioTheme as "dark" | "light" | null) ?? "dark";

    // Bei Impersonate-Sessions auch die Identitaet des Super-Admins
    // mitliefern fuer den Banner.
    let impersonation: {
      bySuperAdminEmail: string;
      bySuperAdminName: string | null;
      expiresAt: string;
    } | null = null;
    if (isImpersonated && session.impersonatedBySuperAdminId) {
      const sa = await prisma.superAdmin.findUnique({
        where: { id: session.impersonatedBySuperAdminId },
        select: { email: true, displayName: true },
      });
      if (sa) {
        impersonation = {
          bySuperAdminEmail: sa.email,
          bySuperAdminName: sa.displayName,
          expiresAt: session.expiresAt.toISOString(),
        };
      }
    }

    // Aktive Feature-Flags fuer diesen Tenant. Frontend nutzt das um
    // Navigations-Eintraege und Sub-Pages zu zeigen/verstecken (z.B.
    // 'print_shop'-Menupunkt nur wenn aktiv). Effektive Werte
    // (Defaults + Tenant-Overrides) aus getEffectiveFlags.
    const effective = await getEffectiveFlags(user.tenantId);
    const activeFeatures: string[] = [];
    for (const [key, enabled] of effective.entries()) {
      if (enabled) activeFeatures.push(key);
    }

    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        tenantId: user.tenantId,
        totpEnabled: user.totpEnabled,
        backupCodesRemaining: remainingBackup,
      },
      tenant,
      // Suspended by billing: every route outside the billing page answers 403.
      billingOnly: req.session.billingOnly === true,
      studioAccent,
      studioTheme,
      studioLogoUrl,
      studioFaviconUrl,
      studioLogoLightUrl,
      impersonation,
      features: activeFeatures,
    };
  });

  // -------------------------------------------------------------------------
  // POST /auth/impersonate-redeem
  // -------------------------------------------------------------------------
  // Tauscht einen Intent-Token (kind='impersonate') gegen eine echte
  // Session. Der Endpoint wird von /auth/impersonate-complete im Studio-
  // Frontend aufgerufen — also auf der Tenant-Subdomain. Damit wird der
  // Session-Cookie korrekt fuer die Tenant-Domain gesetzt.
  //
  // Token ist one-shot (claimSetupToken) und 60s gueltig (siehe
  // setupToken.ts TTL_MS.impersonate). Reuse-Attempts schlagen fehl.
  const impersonateRedeemSchema = z.object({
    token: z.string().min(1),
  });
  app.post("/auth/impersonate-redeem", async (req, reply) => {
    const body = impersonateRedeemSchema.parse(req.body);

    // Claimed right away: the token is spent whatever the checks below say,
    // and only one request can ever turn it into a session.
    const found = await lookupSetupToken(body.token, "impersonate");
    if (!found || !(await claimSetupToken(prisma, found.tokenId))) {
      return reply
        .status(400)
        .send({ error: "invalid_or_expired", message: "Token ungültig oder abgelaufen." });
    }

    const user = await prisma.user.findUnique({
      where: { id: found.userId },
      select: {
        id: true,
        email: true,
        name: true,
        status: true,
        locale: true,
        tenant: {
          select: {
            id: true,
            name: true,
            displayName: true,
            status: true,
            slug: true,
          },
        },
      },
    });
    if (!user || user.status !== "active") {
      return reply.status(400).send({ error: "user_inactive" });
    }
    if (user.tenant.status !== "active") {
      return reply.status(400).send({ error: "tenant_inactive" });
    }

    // Payload aus dem Token holen
    const payload = (found.payload ?? {}) as {
      superAdminId?: string;
      superAdminEmail?: string;
      reason?: string | null;
    };
    if (!payload.superAdminId) {
      return reply.status(400).send({ error: "invalid_payload" });
    }

    const created = await createSession({
      userId: user.id,
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"] ?? null,
      impersonatedBySuperAdminId: payload.superAdminId,
    });
    if (!created) return reply.status(400).send({ error: "user_inactive" });

    reply.setCookie(SESSION_COOKIE, created.token, {
      ...cookieOpts(0, req),
      // 60min — passt zur Server-Side-Session-TTL fuer Impersonate
      maxAge: 60 * 60,
    });

    await logEvent({
      tenantId: user.tenant.id,
      actorType: "super_admin",
      actorId: payload.superAdminId,
      action: "super.tenant.impersonate_redeemed",
      targetType: "user",
      targetId: user.id,
      payload: {
        userEmail: user.email,
        reason: payload.reason ?? null,
      },
      ipAddress: req.ip,
    });

    // Transparenz-Mail an User. Best-effort, blockiert nicht.
    if (payload.superAdminEmail) {
      void sendMail({
        to: user.email,
        ...tmplImpersonationNotice({
          locale: normalizeLocale(user.locale),
          displayName: user.name,
          studioName: user.tenant.displayName ?? user.tenant.name,
          superAdminEmail: payload.superAdminEmail,
          reason: payload.reason ?? null,
        }),
      });
    }

    return { ok: true };
  });

  // -------------------------------------------------------------------------
  // GET /auth/setup-password/check?token=...
  // -------------------------------------------------------------------------
  // Vorab-Lookup vom Frontend, damit die Setup-Page direkt anzeigen kann,
  // ob der Link noch gültig ist (+ wessen Mail dazu gehört, damit der
  // User sieht "ja, das bin ich"). Wir liefern bewusst minimale Daten —
  // genug zum Anzeigen, nichts zum Identitäts-Enumerieren.
  app.get<{ Querystring: { token?: string } }>(
    "/auth/setup-password/check",
    async (req, reply) => {
      const token = req.query.token;
      if (!token) {
        return reply.status(400).send({ error: "missing_token" });
      }
      const found = await lookupSetupToken(token);
      if (!found) {
        return reply.status(404).send({ error: "invalid_or_expired" });
      }
      const user = await prisma.user.findUnique({
        where: { id: found.userId },
        include: {
          tenant: {
            select: { name: true, displayName: true, status: true, billingSuspendedAt: true },
          },
        },
      });
      // A setup link is for invited users only. Someone disabled before they
      // accepted the invitation must not activate the account with it.
      if (!user || user.status !== "invited") {
        return reply.status(404).send({ error: "invalid_or_expired" });
      }
      if (signInAccess(user.role, user.tenant) === "none") {
        return reply.status(409).send({ error: "tenant_inactive" });
      }
      return {
        email: user.email,
        name: user.name,
        tenantName: tenantDisplayName(user.tenant),
        expiresAt: found.expiresAt,
      };
    }
  );

  // -------------------------------------------------------------------------
  // POST /auth/setup-password
  // -------------------------------------------------------------------------
  // Token einlösen, neues Passwort setzen, User-Status auf "active"
  // bringen, sofort eingeloggt landen lassen (Session-Cookie).
  app.post<{ Body: { token: string; password: string } }>(
    "/auth/setup-password",
    {
      config: { rateLimit: { max: 10, timeWindow: "5 minutes" } },
    },
    async (req, reply) => {
      const body = z
        .object({
          token: z.string().min(1).max(500),
          password: z.string().min(12).max(500),
        })
        .parse(req.body);

      const found = await lookupSetupToken(body.token);
      if (!found) {
        return reply.status(404).send({ error: "invalid_or_expired" });
      }

      const user = await prisma.user.findUnique({
        where: { id: found.userId },
        include: { tenant: { select: { status: true, billingSuspendedAt: true } } },
      });
      // A setup link is for invited users only. Someone disabled before they
      // accepted the invitation must not activate the account with it.
      if (!user || user.status !== "invited") {
        return reply.status(404).send({ error: "invalid_or_expired" });
      }
      if (signInAccess(user.role, user.tenant) === "none") {
        return reply.status(409).send({ error: "tenant_inactive" });
      }

      // Passwort setzen, Status auf active, Token verbrauchen — alles
      // in einer Transaktion, damit nicht eine Hälfte greift wenn was
      // schiefgeht.
      const newHash = await hashPassword(body.password);
      const activated = await redeemLink(found, async (tx) => {
        // The status is part of the write: the user may have been disabled
        // since the check above.
        const { count } = await tx.user.updateMany({
          where: { id: user.id, status: "invited" },
          data: { passwordHash: newHash, status: "active" },
        });
        return count === 1 ? true : null;
      });
      if (!activated) {
        return reply.status(404).send({ error: "invalid_or_expired" });
      }

      // Audit
      await logEvent({
        tenantId: user.tenantId,
        actorType: "user",
        actorId: user.id,
        action: "auth.setup_password",
        ipAddress: req.ip,
      });

      // An accepted invitation is a new team member: tell the other owners
      // and admins (fire-and-forget).
      void notifyTeamMemberJoined({
        tenantId: user.tenantId,
        joinedUserId: user.id,
        memberName: user.name,
        memberEmail: user.email,
        role: user.role,
      });

      // Direkt einloggen — Setup ist Onboarding, der erste Studio-Klick
      // soll nicht zur Login-Maske zurückspringen.
      const created = await createSession({
        userId: user.id,
        passwordHash: newHash,
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"] ?? null,
      });
      if (!created) {
        return reply.status(401).send({ error: "invalid_credentials" });
      }
      reply.setCookie(SESSION_COOKIE, created.token, {
        httpOnly: true,
        secure: req.protocol === "https",
        sameSite: "lax",
        path: "/",
        maxAge: 30 * 24 * 60 * 60,
      });

      return {
        ok: true,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
        },
      };
    }
  );

  // -------------------------------------------------------------------------
  // POST /auth/forgot-password — Reset-Mail anfordern
  // -------------------------------------------------------------------------
  // Public, kein Auth. Rate-limited gegen Mail-Bombing. Liefert IMMER
  // 200, egal ob die E-Mail existiert — sonst wäre das ein User-Enumera-
  // tion-Vektor (man könnte testen, ob eine Mail bei einem Tenant
  // existiert). The reply is sent before any lookup, so its timing does not
  // give the answer away either.
  //
  // Tenant-Resolution greift wie ueberall: bei Subdomain/Custom-Domain
  // ist req.tenantId schon gesetzt und wir scopen auf den Tenant. Im
  // Apex-Multi-Mode ohne Header ist tenantId leer — dann faechern wir
  // ueber die Adresse auf und mailen an jedes passende Studio (gedeckelt).
  //
  // Disabled User: keine Mail. Suspended/archived Tenant: keine Mail, except
  // to the owner of a studio that billing suspended (signInAccess).
  // Im "no-mail" Fall trotzdem 200, damit der Caller nicht zwischen
  // "User existiert nicht" und "User ist disabled" unterscheiden kann.
  app.post<{ Body: { email: string } }>(
    "/auth/forgot-password",
    {
      config: { rateLimit: { max: 5, timeWindow: "10 minutes" } },
    },
    async (req, reply) => {
      const body = z
        .object({ email: z.string().email().toLowerCase().max(255) })
        .parse(req.body);

      // Answer first, work afterwards: lookup, token and mail take longer for
      // an address that has an account, and the caller could measure that.
      const tenantId = req.tenantId || (await billingSuspendedTenantOfHost(req));
      requestPasswordReset(body.email, tenantId, req.ip).catch((err) =>
        app.log.error({ err }, "forgot-password: request failed")
      );
      return reply.send({ ok: true });
    }
  );

  /** Background part of POST /auth/forgot-password. */
  async function requestPasswordReset(
    email: string,
    tenantId: string,
    ip: string
  ): Promise<void> {
    // Ohne Tenant-Kontext (Apex im Multi-Mode) koennen wir den Tenant
    // nicht aus dem Host ableiten. Frueher gab es hier ein stilles
    // No-Op — wer nur die Apex-Domain kennt, bekam nie eine Mail. Das
    // trifft besonders Leute, die in mehreren Studios sind.
    //
    // Neu: ueber die Adresse alle in Frage kommenden Studios suchen und
    // je eine Reset-Mail schicken. Die Mail nennt den Studio-Namen, die
    // Empfaengerin kann also unterscheiden. Kein Enumerationsrisiko:
    // die Antwort bleibt der generische 200 und alle Mails gehen an
    // dieselbe Adresse, die der Anfragende ohnehin kontrollieren muss.
    if (!tenantId) {
      // Deckel gegen Mail-Bombing, falls eine Adresse in sehr vielen
      // Studios haengt. Zusaetzlich zum Rate-Limit auf der Route.
      const MAX_FANOUT = 10;
      const users = await prisma.user.findMany({
        where: {
          email,
          status: "active",
          ...maySignInWhere(),
        },
        include: {
          tenant: {
            select: { name: true, displayName: true, status: true, billingSuspendedAt: true },
          },
        },
        orderBy: { createdAt: "asc" },
        take: MAX_FANOUT,
      });

      for (const u of users) {
        try {
          const link = await createSetupTokenIf(
            { userId: u.id, kind: "reset" },
            (now) => now.status === "active" && now.email === u.email
          );
          if (!link) continue;
          const tpl = tmplPasswordReset({
            locale: await userMailLocale(u.id),
            displayName: u.name ?? u.email,
            tenantName: tenantDisplayName(u.tenant),
            resetUrl: buildResetUrl(link.token),
            validHours: 24,
            ipAddress: ip,
          });
          const mailSent = await sendMail({ to: u.email, ...tpl });
          await logEvent({
            tenantId: u.tenantId,
            actorType: "user",
            actorId: u.id,
            action: "auth.password_reset_requested",
            ipAddress: ip,
            payload: { email, via: "apex_fanout", mailSent },
          });
        } catch (err) {
          app.log.warn(
            { err, userId: u.id },
            "forgot-password: apex fanout mail send failed"
          );
        }
      }
      return;
    }

    const user = await prisma.user.findUnique({
      where: {
        tenantId_email: { tenantId, email },
      },
      include: {
        tenant: {
          select: { name: true, displayName: true, status: true, billingSuspendedAt: true },
        },
      },
    });

    // Wir mailen nur wenn alles passt — kein Audit-Leak nach aussen.
    // Aber wir loggen interne Versuche fuer Forensics.
    if (
      user &&
      user.status === "active" &&
      signInAccess(user.role, user.tenant) !== "none"
    ) {
      // Not if the user was disabled or got another address meanwhile: the
      // link would go to an address that no longer belongs to the account.
      const link = await createSetupTokenIf(
        { userId: user.id, kind: "reset" },
        (now) => now.status === "active" && now.email === user.email
      );
      if (!link) return;
      const resetUrl = buildResetUrl(link.token);
      let mailSent = false;
      try {
        const tpl = tmplPasswordReset({
          locale: await userMailLocale(user.id),
          displayName: user.name ?? user.email,
          tenantName: tenantDisplayName(user.tenant),
          resetUrl,
          validHours: 24,
          ipAddress: ip,
        });
        mailSent = await sendMail({ to: user.email, ...tpl });
      } catch (err) {
        app.log.warn(
          { err, userId: user.id },
          "forgot-password: mail send failed"
        );
      }
      await logEvent({
        tenantId: user.tenantId,
        actorType: "user",
        actorId: user.id,
        action: "auth.password_reset_requested",
        ipAddress: ip,
        payload: { email, mailSent },
      });
    } else {
      // Audit auch fuer fehlgeschlagene Versuche (kein User, disabled,
      // tenant nicht active) — hilft bei Brute-Force-Forensik. Wir
      // nutzen actorType=system, da es keinen identifizierten User
      // gibt (der gesendete email-String allein konstituiert keinen
      // Actor — er koennte willkuerlich sein).
      await logEvent({
        tenantId,
        actorType: "system",
        actorId: null,
        action: "auth.password_reset_no_op",
        ipAddress: ip,
        payload: {
          email,
          reason: !user
            ? "user_not_found"
            : user.status !== "active"
            ? "user_not_active"
            : "tenant_not_active",
        },
      });
    }
  }

  // -------------------------------------------------------------------------
  // GET /auth/reset-password/check?token=...
  // -------------------------------------------------------------------------
  // Token-Vorpruefung damit die Frontend-Page direkt "Link ungueltig"
  // anzeigen kann statt erst nach dem Submit. Liefert minimale Daten
  // (E-Mail + Tenant-Name), bewusst nicht die volle User-Info.
  app.get<{ Querystring: { token?: string } }>(
    "/auth/reset-password/check",
    async (req, reply) => {
      const token = req.query.token;
      if (!token) {
        return reply.status(400).send({ error: "missing_token" });
      }
      const found = await lookupSetupToken(token, "reset");
      if (!found) {
        return reply.status(404).send({ error: "invalid_or_expired" });
      }
      const user = await prisma.user.findUnique({
        where: { id: found.userId },
        include: {
          tenant: {
            select: { name: true, displayName: true, status: true, billingSuspendedAt: true },
          },
        },
      });
      if (!user) return reply.status(404).send({ error: "invalid_or_expired" });
      if (user.status !== "active" || signInAccess(user.role, user.tenant) === "none") {
        return reply.status(409).send({ error: "user_or_tenant_inactive" });
      }
      return {
        email: user.email,
        name: user.name,
        tenantName: tenantDisplayName(user.tenant),
        expiresAt: found.expiresAt,
      };
    }
  );

  // -------------------------------------------------------------------------
  // POST /auth/reset-password
  // -------------------------------------------------------------------------
  // Token einloesen, neues Passwort setzen. Im Gegensatz zum Setup-Flow
  // wird NICHT automatisch eingeloggt — der User soll bewusst nochmal
  // ein Login durchlaufen, mit dem neuen Passwort. Sicherer (kein
  // Stolen-Reset-Token-Hijack einer ungewollten Session) und kompatibel
  // mit eventuell aktivem 2FA.
  //
  // Wir invalidieren ALLE bestehenden Sessions des Users — wenn jemand
  // einen Reset gemacht hat, wollen wir verhindern dass eine evtl.
  // geklaute alte Session weiterlaeuft. The same goes for all API tokens.
  app.post<{ Body: { token: string; password: string } }>(
    "/auth/reset-password",
    {
      config: { rateLimit: { max: 10, timeWindow: "5 minutes" } },
    },
    async (req, reply) => {
      const body = z
        .object({
          token: z.string().min(1).max(500),
          password: z.string().min(12).max(500),
        })
        .parse(req.body);

      const found = await lookupSetupToken(body.token, "reset");
      if (!found) {
        return reply.status(404).send({ error: "invalid_or_expired" });
      }

      const user = await prisma.user.findUnique({
        where: { id: found.userId },
        include: { tenant: { select: { status: true, billingSuspendedAt: true } } },
      });
      if (!user) return reply.status(404).send({ error: "invalid_or_expired" });
      if (user.status !== "active" || signInAccess(user.role, user.tenant) === "none") {
        return reply.status(409).send({ error: "user_or_tenant_inactive" });
      }

      const newHash = await hashPassword(body.password);
      const revokedTokens = await redeemLink(found, async (tx) => {
        // Not for a user disabled since the check above.
        const updated = await tx.user.updateMany({
          where: { id: user.id, status: "active" },
          data: { passwordHash: newHash },
        });
        if (updated.count !== 1) return null;
        // Alle Sessions des Users invalidieren — Reset ist auch ein
        // 'evict everywhere'-Trigger.
        await tx.session.deleteMany({ where: { userId: user.id } });
        // API tokens are credentials too: a token minted with a stolen
        // session must not survive the reset. Plugins (Lightroom, Capture
        // One) have to be reconnected afterwards, which is intended.
        const { count } = await tx.apiToken.deleteMany({
          where: { userId: user.id },
        });
        return count;
      });
      if (revokedTokens === null) {
        return reply.status(404).send({ error: "invalid_or_expired" });
      }

      await logEvent({
        tenantId: user.tenantId,
        actorType: "user",
        actorId: user.id,
        action: "auth.password_reset_completed",
        ipAddress: req.ip,
      });
      if (revokedTokens > 0) {
        await logEvent({
          tenantId: user.tenantId,
          actorType: "user",
          actorId: user.id,
          action: "auth.token.revoke_all",
          targetType: "user",
          targetId: user.id,
          payload: { reason: "password_reset", count: revokedTokens },
          ipAddress: req.ip,
        });
      }

      return { ok: true };
    }
  );

  // -------------------------------------------------------------------------
  // GET /auth/confirm-email?token=...
  // -------------------------------------------------------------------------
  // Bestaetigt einen E-Mail-Wechsel der vom User via /account/email-change
  // angestossen wurde. Der Link wurde an die NEUE Adresse geschickt;
  // wenn der User klickt, beweist er Zugriff auf die neue Inbox.
  //
  // Im Gegensatz zu Reset/Setup ist das ein GET (Klick auf Link in der
  // Mail). Wir akzeptieren den GET als Confirm, weil Browser-Default-
  // Verhalten so funktioniert — Mail-Clients oeffnen den Link, der
  // User soll nichts weiter klicken muessen. Die Mail kann nicht durch
  // Prefetch versehentlich eingeloest werden, weil Token nach Erstein-
  // loesung verbraucht sind und der Token-Validate-Check 'usedAt' setzt.
  //
  // Antwort ist HTML, das eine kurze Bestaetigung anzeigt + Link zum
  // Studio. Frontend-Page koennten wir spaeter rendern; aktuell ist
  // ein Mini-HTML einfacher und vermeidet ein Routing-Setup fuer eine
  // selten-genutzte Page.
  app.get<{ Querystring: { token?: string } }>(
    "/auth/confirm-email",
    async (req, reply) => {
      const token = req.query.token;
      if (!token) {
        return reply
          .type("text/html; charset=utf-8")
          .status(400)
          .send(htmlPage("Ungültiger Link", "Es fehlt ein Token im Link."));
      }
      const linkInvalid = () =>
        reply
          .type("text/html; charset=utf-8")
          .status(404)
          .send(
            htmlPage(
              "Link ungültig oder abgelaufen",
              "Der Bestätigungslink ist nicht mehr gültig. Fordere den E-Mail-Wechsel im Studio erneut an."
            )
          );
      const found = await lookupSetupToken(token, "email_change");
      if (!found) return linkInvalid();
      const { newEmail, oldEmail } = (found.payload ?? {}) as {
        newEmail?: string;
        oldEmail?: string;
      };
      if (!newEmail) {
        return reply
          .type("text/html; charset=utf-8")
          .status(500)
          .send(
            htmlPage(
              "Fehler",
              "Der Token-Payload ist beschädigt. Bitte fordere den Wechsel im Studio neu an."
            )
          );
      }

      const user = await prisma.user.findUnique({
        where: { id: found.userId },
        include: { tenant: { select: { name: true, status: true } } },
      });
      if (!user || !isTenantOperational(user.tenant.status) || user.status !== "active") {
        return reply
          .type("text/html; charset=utf-8")
          .status(409)
          .send(
            htmlPage(
              "Account nicht aktiv",
              "Der Account oder Tenant ist nicht aktiv. Wende dich an deinen Studio-Owner."
            )
          );
      }

      // Letzter Kollisions-Check (jemand anderes koennte die neue Adresse
      // zwischenzeitlich genommen haben — z.B. Owner laedt jemanden ein).
      const collision = await prisma.user.findUnique({
        where: {
          tenantId_email: { tenantId: user.tenantId, email: newEmail },
        },
        select: { id: true },
      });
      if (collision && collision.id !== user.id) {
        return reply
          .type("text/html; charset=utf-8")
          .status(409)
          .send(
            htmlPage(
              "E-Mail bereits vergeben",
              "Die Adresse wurde zwischenzeitlich von jemand anderem im Studio belegt. Wähle eine andere."
            )
          );
      }

      // The change was requested for the address the account had back then.
      // If it has another one by now, the request is void. Checked in the
      // write itself, so nothing can slip in between.
      if (!oldEmail) return linkInvalid();
      const changed = await redeemLink(found, async (tx) => {
        const { count } = await tx.user.updateMany({
          where: { id: user.id, status: "active", email: oldEmail },
          data: { email: newEmail },
        });
        return count === 1 ? true : null;
      });
      if (!changed) return linkInvalid();

      await logEvent({
        tenantId: user.tenantId,
        actorType: "user",
        actorId: user.id,
        action: "account.email_changed",
        ipAddress: req.ip,
        payload: { oldEmail: user.email, newEmail },
      });

      return reply
        .type("text/html; charset=utf-8")
        .send(
          htmlPage(
            "E-Mail-Adresse bestätigt",
            `Deine neue E-Mail-Adresse <strong>${escapeHtml(newEmail)}</strong> ist jetzt aktiv. Du kannst dich ab sofort mit der neuen Adresse einloggen.`,
            { ctaText: "Zum Login", ctaUrl: "/login" }
          )
        );
    }
  );

  // -------------------------------------------------------------------------
  // POST /auth/checkout-login
  // -------------------------------------------------------------------------
  // Auto-login on /welcome after the public signup checkout (signup.ts):
  // the new owner pays on Stripe and comes back to their tenant subdomain,
  // where no session cookie exists yet. The welcome page calls this route
  // with the session_id from the success_url query string.
  //
  // A Checkout Session id is not a secret credential: it sits in the
  // success_url (browser history, proxy logs) and POST /billing/subscription
  // hands one to any logged-in team member. So a session id only logs in if
  //   - the session was created by the public signup (metadata
  //     lumio_signup = "true" and lumio_signup_user_id; checkouts started
  //     from the studio never log anyone in),
  //   - the checkout is complete and its payment_status is "paid" or
  //     "no_payment_required" (the signup starts a trial; which of the two
  //     Stripe reports for it is not pinned down, both are accepted),
  //   - it was created at most CHECKOUT_LOGIN_MAX_AGE_S ago,
  //   - its customer is the tenant's Stripe customer and the tenant is
  //     operational (same rule as /auth/login),
  //   - the user who signed up still exists, is active and still an owner
  //     of that tenant; only that user is ever logged in,
  //   - that user has no second factor; otherwise they log in normally,
  //   - it was not used for a login before (claimCheckoutLogin).
  // Single use: the claim row cascades with the user who signed up. Once
  // that user is gone, the check above refuses the session for good (user
  // ids are random UUIDs and never come back), so losing the claim row
  // cannot make the session usable again.
  // Plus rate limit 5/min. If the auto-login is refused, the welcome page
  // sends the user to the regular login.
  if (config.BILLING_ENABLED) {
    app.post<{ Body: { sessionId?: string } }>(
      "/auth/checkout-login",
      {
        config: {
          rateLimit: { max: 5, timeWindow: "1 minute" },
        },
      },
      async (req, reply) => {
        const body = z
          .object({
            sessionId: z.string().startsWith("cs_").min(20).max(200),
          })
          .safeParse(req.body);
        if (!body.success) {
          return reply.status(400).send({ error: "invalid_session_id" });
        }

        // Fetch the session from Stripe; the customer comes as an id.
        let session;
        try {
          session = await getStripe().checkout.sessions.retrieve(
            body.data.sessionId
          );
        } catch (err) {
          // Stripe's error message repeats the session id, so only the
          // error type and code are logged.
          const e = (err ?? {}) as { type?: unknown; code?: unknown };
          app.log.warn(
            { errType: e.type ?? null, errCode: e.code ?? null },
            "auth.checkout_login.stripe_retrieve_failed"
          );
          return reply.status(404).send({ error: "session_not_found" });
        }

        // Tenant-ID + Customer-ID aus der Session lesen
        const tenantId = session.metadata?.lumio_tenant_id;
        const customerId =
          typeof session.customer === "string"
            ? session.customer
            : session.customer?.id ?? null;
        if (!tenantId || !customerId) {
          return reply.status(400).send({
            error: "session_missing_metadata",
            message: "Session ist nicht mit einem Lumio-Tenant verknüpft.",
          });
        }

        const signupUserId = session.metadata?.lumio_signup_user_id;
        if (
          session.metadata?.lumio_signup !== "true" ||
          !signupUserId ||
          session.status !== "complete" ||
          (session.payment_status !== "paid" &&
            session.payment_status !== "no_payment_required")
        ) {
          return reply.status(403).send({ error: "session_not_eligible" });
        }
        const loginWindowEndsAt = new Date(
          (session.created + CHECKOUT_LOGIN_MAX_AGE_S) * 1000
        );
        if (loginWindowEndsAt.getTime() < Date.now()) {
          return reply.status(410).send({ error: "session_expired" });
        }

        // Konsistenz-Check: Tenant existiert UND die in der DB
        // gespeicherte stripeCustomerId stimmt mit der Session.
        // Verhindert dass jemand mit einer fremden cs_-ID Zugang
        // zu einem anderen Tenant bekommt.
        const tenant = await prisma.tenant.findUnique({
          where: { id: tenantId },
          select: { id: true, status: true, stripeCustomerId: true },
        });
        if (!tenant) {
          return reply.status(404).send({ error: "tenant_not_found" });
        }
        if (tenant.stripeCustomerId !== customerId) {
          app.log.warn(
            {
              tenantId,
              sessionCustomerId: customerId,
              dbCustomerId: tenant.stripeCustomerId,
            },
            "auth.checkout_login.customer_mismatch"
          );
          return reply.status(403).send({
            error: "customer_mismatch",
            message: "Session gehört nicht zu diesem Tenant.",
          });
        }
        if (!isTenantOperational(tenant.status)) {
          return reply.status(403).send({ error: "tenant_inactive" });
        }

        // Only the user who signed up, and only while they are still an
        // active owner of this tenant. Nobody else is ever logged in.
        const owner = await prisma.user.findUnique({
          where: { id: signupUserId },
          select: {
            id: true,
            tenantId: true,
            role: true,
            status: true,
            totpEnabled: true,
          },
        });
        if (
          !owner ||
          owner.tenantId !== tenant.id ||
          owner.role !== "owner" ||
          owner.status !== "active"
        ) {
          return reply.status(403).send({ error: "session_not_eligible" });
        }

        // Never skip a second factor: with TOTP or a passkey the owner
        // logs in through /auth/login and its challenge.
        const passkeyCount = await prisma.webauthnCredential.count({
          where: { userId: owner.id },
        });
        if (owner.totpEnabled || passkeyCount > 0) {
          return reply.status(403).send({ error: "two_factor_required" });
        }

        // Claim the session before creating the login, so a replay fails
        // even if the session creation below fails.
        const claimed = await claimCheckoutLogin({
          sessionId: body.data.sessionId,
          userId: owner.id,
          expiresAt: loginWindowEndsAt,
        });
        if (!claimed) {
          return reply.status(409).send({ error: "session_already_used" });
        }

        // Session-Cookie ausstellen. 30 Tage wie bei /auth/login.
        const created = await createSession({
          userId: owner.id,
          ipAddress: req.ip,
          userAgent: req.headers["user-agent"] ?? null,
        });
        if (!created) {
          return reply.status(403).send({ error: "session_not_eligible" });
        }
        reply.setCookie(SESSION_COOKIE, created.token, cookieOpts(30, req));

        await logEvent({
          tenantId,
          actorType: "user",
          actorId: owner.id,
          action: "auth.login.checkout",
          ipAddress: req.ip,
        });

        app.log.info(
          { tenantId, userId: owner.id },
          "auth.checkout_login.success"
        );
        return { ok: true };
      }
    );
  }
}

/** Redeems a mailed link in one transaction: locks the user row (see
 *  lockUser() for the order), claims the token, closes the user's other open
 *  links, then runs `write`. Returns null, with nothing
 *  changed, if the token was used or revoked since the lookup or if `write`
 *  returns null because its condition did not hold. */
async function redeemLink<T>(
  link: { tokenId: string; userId: string },
  write: (tx: Prisma.TransactionClient) => Promise<T | null>
): Promise<T | null> {
  class LinkGone extends Error {}
  try {
    return await prisma.$transaction(async (tx) => {
      await lockUser(tx, link.userId);
      if (!(await claimSetupToken(tx, link.tokenId))) throw new LinkGone();
      await revokeOpenTokens(tx, link.userId);
      const result = await write(tx);
      // Throwing rolls the claim back.
      if (result === null) throw new LinkGone();
      return result;
    });
  } catch (err) {
    if (err instanceof LinkGone) return null;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Mini-HTML-Renderer fuer Confirm-Email-Response
// ---------------------------------------------------------------------------
// Wir rendern direkt aus der API ein einfaches HTML-Page, weil
// Mail-Clients den Link "naked" oeffnen und es schlechtes UX waere,
// den User durch ein Frontend-Round-Trip zu schicken. Stilistisch
// halten wir es minimal — eine bordless Page mit Logo, Titel,
// Erklaerung, CTA zum Studio.
function htmlPage(
  title: string,
  body: string,
  cta?: { ctaText: string; ctaUrl: string }
): string {
  const ctaHtml = cta
    ? `<p style="margin-top:1.5rem;"><a href="${escapeAttr(cta.ctaUrl)}" style="display:inline-block;background:#FF4D2E;color:#FAF8F5;padding:0.6rem 1.2rem;border-radius:4px;text-decoration:none;font-weight:500;">${escapeHtml(cta.ctaText)}</a></p>`
    : "";
  return `<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · Lumio</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0e0e10; color: #e8e8eb; margin: 0; padding: 0; min-height: 100vh; display:flex; align-items:center; justify-content:center; }
  .card { background: #18181b; border: 1px solid #2a2a30; border-radius: 8px; padding: 2rem; max-width: 480px; margin: 1rem; }
  h1 { color: #FF4D2E; font-size: 1.5rem; margin: 0 0 0.75rem 0; font-weight: 500; }
  p { color: #b0b0b8; line-height: 1.55; margin: 0.5rem 0; }
  strong { color: #e8e8eb; }
</style>
</head>
<body>
<div class="card">
<h1>${escapeHtml(title)}</h1>
<p>${body}</p>
${ctaHtml}
</div>
</body>
</html>`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeAttr(s: string): string {
  return escapeHtml(s);
}
