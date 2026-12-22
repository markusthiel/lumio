/**
 * Lumio API — Password-Reset / Setup Tokens
 *
 * Verwaltet password_reset_tokens (siehe schema). Initial gibt's nur
 * den "setup"-Flow für neu eingeladene Tenant-Owner; "reset" (Passwort
 * vergessen) ist vorbereitet, aber noch nicht verdrahtet.
 *
 * The table also records used signup Checkout Sessions (kind
 * "checkout_login", see claimCheckoutLogin) so that each one logs in at
 * most once.
 *
 * Token-Sicherheit:
 *   - Klartext-Token nur einmal in der Mail; in der DB nur SHA-256-Hash
 *   - Default-Lebensdauer 72h (3 Tage) für setup — lang genug dass die
 *     Mail nicht im Spam liegt wenn der Owner Urlaub hat
 *   - One-Shot: nach Verwendung wird usedAt gesetzt und der Token ist
 *     nicht mehr einlösbar
 */
import { randomBytes, createHash } from "node:crypto";
import { Prisma } from "@prisma/client";

import { prisma } from "../db.js";
import { config } from "../config.js";
import { signInAccess, type TenantSuspension } from "./tenant.js";

function newToken(): string {
  // 32 bytes base64url = 43 chars, ausreichend Entropie + URL-safe.
  return randomBytes(32).toString("base64url");
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Voll-qualifizierte URL zur Setup-Page. PUBLIC_URL ist die Studio-
 *  URL (z.B. https://studio.lumio-cloud.de). */
export function buildSetupUrl(token: string): string {
  const base = config.PUBLIC_URL.replace(/\/+$/, "");
  return `${base}/auth/setup-password?token=${encodeURIComponent(token)}`;
}

/** Voll-qualifizierte URL zur Passwort-Reset-Page. Anderer Pfad als
 *  Setup damit das Frontend pro Kind passende UX zeigt (Setup = Welcome,
 *  Reset = Passwort-Aenderung). */
export function buildResetUrl(token: string): string {
  const base = config.PUBLIC_URL.replace(/\/+$/, "");
  return `${base}/auth/reset-password?token=${encodeURIComponent(token)}`;
}

/** Fully qualified URL for confirming an email change. The link goes to
 *  the NEW address; the change takes effect as soon as the user clicks it.
 *
 *  Unlike setup and reset, there is no frontend page for this: the API
 *  route GET /auth/confirm-email (auth.ts) answers with its own HTML page.
 *  The link must therefore carry the /api/v1 prefix, otherwise the reverse
 *  proxy hands it to the frontend, which answers 404. */
export function buildEmailChangeUrl(token: string): string {
  const base = config.PUBLIC_URL.replace(/\/+$/, "");
  return `${base}/api/v1/auth/confirm-email?token=${encodeURIComponent(token)}`;
}

/** Token-Kinds. 'setup' = Erstanmeldung nach Invite (72h TTL),
 *  'reset' = Passwort vergessen (24h TTL, knapper weil Recovery-Mails
 *  schneller benutzt werden sollten), 'email_change' = E-Mail-Wechsel
 *  bestaetigen (24h TTL), 'impersonate' = Einmal-Token fuer Super-Admin-
 *  Cross-Subdomain-Login (60s TTL, one-shot).
 *  'checkout_login' = record that a signup Checkout Session was used for
 *  the auto-login (claimCheckoutLogin). These rows are written already
 *  used and never looked up as a token; their expiresAt is the end of the
 *  login window, the TTL below is only the default for that window. */
export type TokenKind =
  | "setup"
  | "reset"
  | "email_change"
  | "impersonate"
  | "checkout_login";

const TTL_MS: Record<TokenKind, number> = {
  setup: 72 * 60 * 60 * 1000,
  reset: 24 * 60 * 60 * 1000,
  email_change: 24 * 60 * 60 * 1000,
  impersonate: 60 * 1000, // 60 Sekunden — nur zum Cross-Domain-Redeem
  checkout_login: 60 * 60 * 1000, // see CHECKOUT_LOGIN_MAX_AGE_S in auth.ts
};

export interface CreateSetupTokenResult {
  /** Klartext-Token — einmalig an Mail-Versand übergeben, nicht speichern. */
  token: string;
  /** ID des persistierten Token-Eintrags — für Audit-Verweise. */
  tokenId: string;
  expiresAt: Date;
}

/** The parts of a user that decide whether a mailed link may exist. */
export interface LockedUser {
  status: string;
  role: string;
  email: string;
  passwordHash: string;
}

/** Locks the user row for the rest of the transaction and reads its current
 *  state. Returns null if the user is gone.
 *
 *  Lock order: tenant, user, then tokens and sessions. Every transaction that changes the
 *  password, the address or the status and also writes tokens starts with
 *  this lock. Without it, two links of one user, or a link and a password
 *  change, could each hold a token the other one needs. */
export async function lockUser(
  tx: Prisma.TransactionClient,
  userId: string
): Promise<LockedUser | null> {
  const rows = await tx.$queryRaw<LockedUser[]>`
    SELECT status::text AS status, role::text AS role, email::text AS email, "passwordHash"
    FROM users WHERE id = ${userId}::uuid
    FOR NO KEY UPDATE`;
  return rows[0] ?? null;
}

/** Locks studio and user before a session or an API token is created. Returns
 *  null if the user may not log in (any more). A password change, a disable
 *  or archiving the studio deletes what exists by then, so a login checked
 *  earlier must not add something afterwards.
 *
 *  `allowBillingOnly` also accepts the owner of a studio that billing
 *  suspended. Only for sessions, which are limited to the billing page then
 *  (plugins/billing-only.ts); never for API tokens. */
export async function lockLoginUser(
  tx: Prisma.TransactionClient,
  userId: string,
  { allowBillingOnly = false } = {}
): Promise<(LockedUser & { billingOnly: boolean }) | null> {
  const [tenant] = await tx.$queryRaw<TenantSuspension[]>`
    SELECT status::text AS status, "billingSuspendedAt" FROM tenants
    WHERE id = (SELECT "tenantId" FROM users WHERE id = ${userId}::uuid)
    FOR SHARE`;
  if (!tenant) return null;
  const user = await lockUser(tx, userId);
  if (user?.status !== "active") return null;
  const access = signInAccess(user.role, tenant);
  if (access === "none" || (access === "billing_only" && !allowBillingOnly)) return null;
  return { ...user, billingOnly: access === "billing_only" };
}

/** Creates a link only if `holds` accepts the user row, read under its lock.
 *  Returns null otherwise. For links that depend on an earlier check, such as
 *  a verified password: if the account changes at the same moment, the change
 *  either finds and closes the new link, or no link is created. */
export async function createSetupTokenIf(
  args: Omit<Parameters<typeof createSetupToken>[0], "tx">,
  holds: (user: LockedUser) => boolean
): Promise<CreateSetupTokenResult | null> {
  return prisma.$transaction(async (tx) => {
    const user = await lockUser(tx, args.userId);
    if (!user || !holds(user)) return null;
    return createSetupToken({ ...args, tx });
  });
}

export async function createSetupToken(args: {
  userId: string;
  ttlMs?: number;
  kind?: TokenKind;
  /** Token-spezifischer Payload (z.B. { newEmail: "..." } fuer
   *  email_change). Wird beim Lookup mitgeliefert. */
  payload?: Record<string, unknown>;
  /** Transaction to write in; it must hold the user lock (lockUser). */
  tx?: Prisma.TransactionClient;
}): Promise<CreateSetupTokenResult> {
  const db = args.tx ?? prisma;
  const kind: TokenKind = args.kind ?? "setup";
  const token = newToken();
  const tokenHash = hashToken(token);
  const expiresAt = new Date(Date.now() + (args.ttlMs ?? TTL_MS[kind]));

  // Existierende offene Tokens DESSELBEN KIND für denselben User
  // zurücksetzen. Wir invalidieren NICHT kind-uebergreifend — ein
  // ausstehender Setup-Token (Invite-Mail unterwegs) soll nicht
  // durch einen Reset-Request weggeworfen werden.
  await db.passwordResetToken.updateMany({
    where: { userId: args.userId, kind, usedAt: null },
    data: { usedAt: new Date() },
  });

  const row = await db.passwordResetToken.create({
    data: {
      userId: args.userId,
      tokenHash,
      kind,
      expiresAt,
      // Prisma's InputJsonValue ist strikter als Record<string, unknown>;
      // wir wissen dass das nur einfache plain-Objects sind und casten.
      payload: (args.payload ?? null) as never,
    },
  });

  return { token, tokenId: row.id, expiresAt };
}

/** Closes every open mailed link of a user: setup, reset and pending email
 *  change (and an unredeemed impersonation link, which lives 60 seconds).
 *  Call it in the transaction that changes the password or the address or
 *  disables the user, after lockUser(); a link sent before that must not work
 *  afterwards. */
export async function revokeOpenTokens(
  tx: Prisma.TransactionClient,
  userId: string
): Promise<void> {
  await tx.passwordResetToken.updateMany({
    where: { userId, usedAt: null },
    data: { usedAt: new Date() },
  });
}

export interface SetupTokenLookup {
  tokenId: string;
  userId: string;
  expiresAt: Date;
  /** Token-spezifischer Payload (z.B. { newEmail } fuer email_change).
   *  Bei setup/reset typischerweise null. */
  payload: Record<string, unknown> | null;
}

/** Schlägt einen Token nach. Gibt null zurück wenn Token unbekannt,
 *  abgelaufen, bereits verwendet, oder ein anderer Kind als erwartet.
 *  expectedKind erlaubt die Funktion fuer Setup und Reset zu nutzen
 *  ohne Cross-Kind-Verwechslung (ein Reset-Token darf nicht beim
 *  Setup-Flow eingelöst werden — Setup setzt die Identität anders
 *  als Reset). */
export async function lookupSetupToken(
  token: string,
  expectedKind: TokenKind = "setup"
): Promise<SetupTokenLookup | null> {
  if (!token) return null;
  const tokenHash = hashToken(token);
  const row = await prisma.passwordResetToken.findUnique({
    where: { tokenHash },
    select: {
      id: true,
      userId: true,
      kind: true,
      expiresAt: true,
      usedAt: true,
      payload: true,
    },
  });
  if (!row) return null;
  if (row.kind !== expectedKind) return null;
  if (row.usedAt) return null;
  if (row.expiresAt < new Date()) return null;
  return {
    tokenId: row.id,
    userId: row.userId,
    expiresAt: row.expiresAt,
    payload: (row.payload as Record<string, unknown> | null) ?? null,
  };
}

/** Claims a token for one redemption: marks it used only if it is still
 *  unused and not expired. Returns false if another request was faster; the
 *  caller must then refuse. lookupSetupToken() alone does not guarantee
 *  this, two requests can pass it at the same moment. */
export async function claimSetupToken(
  tx: Prisma.TransactionClient,
  tokenId: string
): Promise<boolean> {
  const { count } = await tx.passwordResetToken.updateMany({
    where: { id: tokenId, usedAt: null, expiresAt: { gt: new Date() } },
    data: { usedAt: new Date() },
  });
  return count === 1;
}

/** Records that a Stripe Checkout Session was used for the auto-login after
 *  signup (POST /auth/checkout-login). The row is stored as already used and
 *  only the hash of the session id is kept. Because tokenHash is unique, a
 *  second claim of the same session fails, so a session id logs in at most
 *  once. expiresAt should not end before the login window does, so the
 *  record outlives every attempt that could still be accepted.
 *
 *  Returns false if the session was claimed before. */
export async function claimCheckoutLogin(args: {
  sessionId: string;
  userId: string;
  expiresAt: Date;
}): Promise<boolean> {
  try {
    await prisma.passwordResetToken.create({
      data: {
        userId: args.userId,
        tokenHash: hashToken(`checkout_login:${args.sessionId}`),
        kind: "checkout_login" satisfies TokenKind,
        expiresAt: args.expiresAt,
        usedAt: new Date(),
      },
    });
    return true;
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      return false;
    }
    throw err;
  }
}
