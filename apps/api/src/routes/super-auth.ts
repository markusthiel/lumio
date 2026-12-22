/**
 * Lumio API — Super-Admin Authentication Routes
 *
 * Eigene Login-/Logout-/Me-Endpoints, separat vom Tenant-User-Auth.
 * Cookie: SUPER_ADMIN_COOKIE (siehe super-auth.ts).
 *
 * Routes:
 *   POST /super/auth/login        — E-Mail + Passwort → Session-Cookie
 *                                   ODER {requiresTotp, challenge} bei 2FA
 *   POST /super/auth/login/totp   — Challenge + TOTP-/Backup-Code → Session
 *   POST /super/auth/logout       — Session löschen + Cookie clearen
 *   GET  /super/auth/me           — aktuell eingeloggten Super-Admin liefern
 *   POST /super/auth/totp/setup   — 2FA-Einrichtung starten (QR-Code)
 *   POST /super/auth/totp/activate— ersten Code prüfen, Backup-Codes liefern
 *   POST /super/auth/totp/disable — 2FA aus (mit aktuellem Code bestätigen)
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { SuperAdmin } from "@prisma/client";
import { z } from "zod";

import { config } from "../config.js";
import {
  challengeMatchesPassword,
  createLoginChallenge,
  verifyLoginChallenge,
} from "../services/loginChallenge.js";
import {
  activateSuperTotp,
  disableSuperTotp,
  setupSuperTotp,
  superBackupCodeCount,
  verifySuperTotp,
} from "../services/super-totp.js";

import { prisma } from "../db.js";
import {
  SUPER_ADMIN_COOKIE,
  createSuperAdminSession,
  revokeSuperAdminSession,
  verifySuperAdminPassword,
} from "../services/super-auth.js";
import {
  clearSecondFactorAttempts,
  reserveSecondFactorAttempt,
} from "../services/second-factor-limit.js";
import { replySecondFactorThrottled } from "../lib/second-factor-throttled.js";
import { logEvent } from "../services/audit.js";

const loginSchema = z.object({
  email: z.string().email().max(200),
  password: z.string().min(1).max(500),
});

const loginTotpSchema = z.object({
  challenge: z.string().min(1).max(2000),
  token: z.string().min(6).max(20),
});

const totpTokenSchema = z.object({
  token: z.string().min(6).max(20),
});

/** Session anlegen, Cookie setzen, lastLoginAt + Audit. Gemeinsamer
 *  Abschluss für den Login mit und ohne zweiten Faktor. Answers like a failed
 *  login if the password was changed since `admin` was read. */
async function issueSuperSession(
  admin: SuperAdmin,
  req: FastifyRequest,
  reply: FastifyReply,
  method: "password" | "totp" | "backup_code"
) {
  const created = await createSuperAdminSession({
    superAdminId: admin.id,
    passwordHash: admin.passwordHash,
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"] ?? null,
  });

  if (!created) {
    return reply.status(401).send({
      error: "invalid_credentials",
      message: "Invalid email or password",
    });
  }

  await prisma.superAdmin.update({
    where: { id: admin.id },
    data: { lastLoginAt: new Date() },
  });

  await logEvent({
    tenantId: null,
    actorType: "super_admin",
    actorId: admin.id,
    action: "super.login.success",
    ipAddress: req.ip,
    payload: { method },
  });

  reply.setCookie(SUPER_ADMIN_COOKIE, created.token, {
    httpOnly: true,
    secure: req.protocol === "https",
    sameSite: "lax",
    path: "/",
    maxAge: 30 * 24 * 60 * 60, // 30 Tage in Sekunden
  });

  return {
    admin: {
      id: admin.id,
      email: admin.email,
      displayName: admin.displayName,
    },
    // Pflicht-2FA aktiv, aber noch nicht eingerichtet → Frontend
    // schickt direkt zur Einrichtung (/super/account).
    totpSetupRequired: config.SUPER_ADMIN_REQUIRE_2FA && !admin.totpEnabled,
  };
}

// Dummy-Hash, damit Login-Anfragen mit unbekannter E-Mail dieselbe
// CPU-Last erzeugen wie mit echter — verhindert Timing-Enumeration.
const DUMMY_HASH =
  "$argon2id$v=19$m=19456,t=2,p=1$ZHVtbXlzYWx0ZHVtbXlzYWx0$" +
  "abcdefghijklmnopqrstuvwxyz0123456789abcd";

export async function registerSuperAuthRoutes(app: FastifyInstance) {
  app.post(
    "/super/auth/login",
    {
      config: {
        rateLimit: { max: 10, timeWindow: "5 minutes" },
      },
    },
    async (req, reply) => {
      const body = loginSchema.parse(req.body);

      const admin = await prisma.superAdmin.findUnique({
        where: { email: body.email.toLowerCase() },
      });

      // Wir verifizieren immer ein Passwort — auch wenn admin null ist,
      // gegen den Dummy-Hash. Sonst verrät die Antwortzeit, ob die
      // E-Mail existiert.
      const validPwd = admin
        ? await verifySuperAdminPassword(admin.passwordHash, body.password)
        : await verifySuperAdminPassword(DUMMY_HASH, body.password);

      if (!admin || !validPwd) {
        // Audit: failed login (kein tenantId — Super-Admin ist global)
        await logEvent({
          tenantId: null,
          actorType: "super_admin",
          actorId: admin?.id ?? null,
          action: "super.login.failed",
          ipAddress: req.ip,
          payload: { email: body.email, reason: !admin ? "no_user" : "bad_password" },
        });
        return reply.status(401).send({
          error: "invalid_credentials",
          message: "Invalid email or password",
        });
      }

      // Zweiter Faktor aktiv → erst Challenge, Session gibt's in Schritt 2.
      if (admin.totpEnabled) {
        return {
          requiresTotp: true,
          challenge: createLoginChallenge({
            userId: admin.id,
            passwordHash: admin.passwordHash,
            ipAddress: req.ip,
            userAgent: req.headers["user-agent"] ?? null,
            scope: "super",
          }),
        };
      }

      return issueSuperSession(admin, req, reply, "password");
    }
  );

  app.post(
    "/super/auth/login/totp",
    {
      config: {
        rateLimit: { max: 10, timeWindow: "5 minutes" },
      },
    },
    async (req, reply) => {
      const body = loginTotpSchema.parse(req.body);
      const claims = verifyLoginChallenge(body.challenge, {
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"] ?? null,
        scope: "super",
      });
      if (!claims) {
        return reply.status(401).send({ error: "invalid_challenge" });
      }

      const admin = await prisma.superAdmin.findUnique({
        where: { id: claims.uid },
      });
      // Void if the password was changed after it was checked in step 1.
      if (!admin || !challengeMatchesPassword(claims, admin.passwordHash)) {
        return reply.status(401).send({ error: "invalid_credentials" });
      }

      // Per account, on top of the per-address route limit above.
      const wait = await reserveSecondFactorAttempt("super-login", claims.uid);
      if (wait > 0) return replySecondFactorThrottled(reply, wait);

      const method = await verifySuperTotp(claims.uid, body.token);
      if (!method) {
        await logEvent({
          tenantId: null,
          actorType: "super_admin",
          actorId: claims.uid,
          action: "super.login.totp.failed",
          ipAddress: req.ip,
        });
        return reply.status(401).send({ error: "invalid_token" });
      }
      await clearSecondFactorAttempts("super-login", claims.uid);

      return issueSuperSession(admin, req, reply, method);
    }
  );

  app.post("/super/auth/logout", async (req, reply) => {
    if (req.superAdmin) {
      await revokeSuperAdminSession(req.superAdmin.session.id);
      await logEvent({
        tenantId: null,
        actorType: "super_admin",
        actorId: req.superAdmin.admin.id,
        action: "super.logout",
        ipAddress: req.ip,
      });
    }
    reply.clearCookie(SUPER_ADMIN_COOKIE, { path: "/" });
    return { ok: true };
  });

  app.get("/super/auth/me", async (req, reply) => {
    if (!req.superAdmin) {
      return reply.status(401).send({ error: "not_authenticated" });
    }
    return {
      admin: {
        id: req.superAdmin.admin.id,
        email: req.superAdmin.admin.email,
        displayName: req.superAdmin.admin.displayName,
        lastLoginAt: req.superAdmin.admin.lastLoginAt,
        totpEnabled: req.superAdmin.admin.totpEnabled,
        backupCodesRemaining: req.superAdmin.admin.totpEnabled
          ? await superBackupCodeCount(req.superAdmin.admin.id)
          : 0,
      },
      totpRequired: config.SUPER_ADMIN_REQUIRE_2FA,
    };
  });

  // -------------------------------------------------------------------------
  // 2FA-Verwaltung für den eingeloggten Super-Admin
  // -------------------------------------------------------------------------
  app.post("/super/auth/totp/setup", async (req, reply) => {
    const s = req.requireSuperAdmin();
    try {
      return await setupSuperTotp(s.admin.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "error";
      return reply.status(400).send({ error: msg });
    }
  });

  app.post(
    "/super/auth/totp/activate",
    { config: { rateLimit: { max: 10, timeWindow: "5 minutes" } } },
    async (req, reply) => {
      const s = req.requireSuperAdmin();
      const body = totpTokenSchema.parse(req.body);
      try {
        const { backupCodes } = await activateSuperTotp(s.admin.id, body.token);
        await logEvent({
          tenantId: null,
          actorType: "super_admin",
          actorId: s.admin.id,
          action: "super.totp.enabled",
          ipAddress: req.ip,
        });
        return { backupCodes };
      } catch (err) {
        const msg = err instanceof Error ? err.message : "error";
        return reply
          .status(msg === "invalid_token" ? 401 : 400)
          .send({ error: msg });
      }
    }
  );

  app.post(
    "/super/auth/totp/disable",
    { config: { rateLimit: { max: 10, timeWindow: "5 minutes" } } },
    async (req, reply) => {
      const s = req.requireSuperAdmin();
      // Pflicht-2FA: Ausschalten nur über die CLI (create-super-admin
      // --disable-2fa), nicht per Klick.
      if (config.SUPER_ADMIN_REQUIRE_2FA) {
        return reply.status(403).send({ error: "totp_required" });
      }
      const body = totpTokenSchema.parse(req.body);
      const wait = await reserveSecondFactorAttempt("super-disable", s.admin.id);
      if (wait > 0) return replySecondFactorThrottled(reply, wait);
      const ok = await disableSuperTotp(s.admin.id, body.token);
      if (!ok) {
        return reply.status(401).send({ error: "invalid_token" });
      }
      await clearSecondFactorAttempts("super-disable", s.admin.id);
      await logEvent({
        tenantId: null,
        actorType: "super_admin",
        actorId: s.admin.id,
        action: "super.totp.disabled",
        ipAddress: req.ip,
      });
      return { ok: true };
    }
  );
}
