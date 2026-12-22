/**
 * Lumio API — Gallery Visitor Session
 *
 * Wenn ein Kunde eine Galerie freigeschaltet hat (über Token in URL und
 * ggf. Passwort), setzen wir ein kurzlebiges signiertes Cookie. Damit
 * muss der Browser den Token nicht bei jedem Request mitschicken (was
 * im Referrer-Header leaken könnte) und das Passwort wird nur einmal
 * geprüft.
 *
 * Cookie-Payload (HMAC-signiert über SESSION_SECRET):
 *   {
 *     gid: <gallery-id>,
 *     aid: <access-id | null>,    // null wenn kein Token verwendet (z.B. nur Passwort)
 *     pw:  boolean,                // wurde das Galerie-Passwort eingegeben?
 *     exp: <unix-ms>
 *   }
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { config } from "../config.js";

const VISITOR_TTL_MS = 8 * 60 * 60 * 1000; // 8h

export const VISITOR_COOKIE_PREFIX = "lumio_v_"; // ein Cookie pro Galerie

export interface VisitorClaims {
  gid: string;
  aid: string | null;
  pw: boolean;
  /** Fingerabdruck des Passworts, gegen das freigeschaltet wurde
   *  (Galerie- oder Link-Passwort). Ändert/entfernt der Studio das
   *  Passwort, passt der Fingerabdruck nicht mehr → neue Eingabe nötig.
   *  null/fehlt = es war kein Passwort nötig. */
  pwfp?: string | null;
  /** Set when the gallery was opened through the customer portal (#100):
   *  the customer's id. Such a cookie is only good while that customer is
   *  still signed in and still has the access (re-checked per request). */
  cus?: string | null;
  exp: number;
}

function sign(payload: string): string {
  return createHmac("sha256", config.SESSION_SECRET)
    .update(payload)
    .digest("base64url");
}

export function createVisitorToken(claims: Omit<VisitorClaims, "exp">): string {
  const full: VisitorClaims = {
    ...claims,
    exp: Date.now() + VISITOR_TTL_MS,
  };
  const payload = Buffer.from(JSON.stringify(full)).toString("base64url");
  const sig = sign(payload);
  return `${payload}.${sig}`;
}

/**
 * Checks the signature and parses the payload. Shared by the gallery and the
 * landing page tokens, which differ only in their claims. Expiry is checked
 * by the callers.
 */
function readSigned(token: string): Record<string, unknown> | null {
  if (!token || !token.includes(".")) return null;
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return null;

  const expected = sign(payload);
  if (
    expected.length !== sig.length ||
    !timingSafeEqual(Buffer.from(expected), Buffer.from(sig))
  ) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8")
    );
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function verifyVisitorToken(token: string): VisitorClaims | null {
  const claims = readSigned(token) as VisitorClaims | null;
  if (!claims) return null;
  // A landing page token carries "k". Never accept one as a gallery token,
  // even though the cookie names already keep the two apart.
  if ("k" in claims) return null;
  if (typeof claims.exp !== "number" || claims.exp < Date.now()) return null;
  return claims;
}

/**
 * Short fingerprint of a password hash, stored in the visitor cookie. The
 * hash changes whenever the password does, so changing or removing a
 * password invalidates every cookie issued against the old one.
 */
export function passwordFingerprint(hash: string): string {
  return createHash("sha256").update(hash).digest("hex").slice(0, 16);
}

/** Cookie-Name für eine bestimmte Galerie. */
export function visitorCookieName(galleryId: string): string {
  // gallery-id mit base32-Suffix wäre sauberer, aber UUID hat schon nur
  // Hex+Dash und ist cookie-safe.
  return `${VISITOR_COOKIE_PREFIX}${galleryId.replace(/-/g, "")}`;
}

/**
 * Signature in the header image URL that a locked gallery hands out for its
 * link preview (WhatsApp, Slack …): such services fetch the image without a
 * cookie. Bound to the gallery and the image; no expiry, because the preview
 * metadata is cached and a link may be shared much later.
 */
export function heroPreviewSignature(galleryId: string, storageKey: string): string {
  return sign(`hero-preview:${galleryId}:${storageKey}`);
}

export function isHeroPreviewSignature(
  value: unknown,
  galleryId: string,
  storageKey: string
): boolean {
  if (typeof value !== "string") return false;
  const expected = Buffer.from(heroPreviewSignature(galleryId, storageKey));
  const given = Buffer.from(value);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// ---------------------------------------------------------------------------
// Landing pages
// ---------------------------------------------------------------------------
// A password-protected landing page is unlocked with its own cookie. It is
// kept apart from the gallery cookies on purpose: unlocking a page never
// unlocks the galleries on it (a page lists, it does not grant access), and
// unlocking a gallery says nothing about a page.

export const PAGE_VISITOR_COOKIE_PREFIX = "lumio_p_"; // one cookie per page

export interface PageVisitorClaims {
  /** Marks the token as a page token, see verifyVisitorToken(). */
  k: "page";
  pid: string;
  /** Fingerprint of the page password the visitor unlocked with. */
  pwfp: string;
  exp: number;
}

export function createPageVisitorToken(
  claims: Pick<PageVisitorClaims, "pid" | "pwfp">
): string {
  const full: PageVisitorClaims = {
    k: "page",
    ...claims,
    exp: Date.now() + VISITOR_TTL_MS,
  };
  const payload = Buffer.from(JSON.stringify(full)).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

export function verifyPageVisitorToken(
  token: string
): PageVisitorClaims | null {
  const claims = readSigned(token) as PageVisitorClaims | null;
  if (!claims) return null;
  if (
    claims.k !== "page" ||
    typeof claims.pid !== "string" ||
    typeof claims.pwfp !== "string"
  ) {
    return null;
  }
  if (typeof claims.exp !== "number" || claims.exp < Date.now()) return null;
  return claims;
}

/** Cookie name for a landing page (the UUID is cookie-safe, dashes removed). */
export function pageVisitorCookieName(pageId: string): string {
  return `${PAGE_VISITOR_COOKIE_PREFIX}${pageId.replace(/-/g, "")}`;
}

// ---------------------------------------------------------------------------
// Upload links
// ---------------------------------------------------------------------------
// Unlocking a password-protected upload link. Like a page token, it opens
// nothing else.

const UPLOAD_LINK_TTL_MS = 24 * 60 * 60 * 1000;

export interface UploadLinkClaims {
  /** Marks the token as an upload-link token, see verifyVisitorToken(). */
  k: "upload";
  lid: string;
  /** Fingerprint of the link password the guest unlocked with. */
  pwfp: string;
  exp: number;
}

/** Valid for 24 hours, but not longer than the link itself. */
export function createUploadLinkToken(link: {
  id: string;
  passwordHash: string;
  expiresAt: Date | null;
}): { token: string; maxAgeSeconds: number } {
  const now = Date.now();
  const exp = Math.min(now + UPLOAD_LINK_TTL_MS, link.expiresAt?.getTime() ?? Infinity);
  const claims: UploadLinkClaims = {
    k: "upload",
    lid: link.id,
    pwfp: passwordFingerprint(link.passwordHash),
    exp,
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return {
    token: `${payload}.${sign(payload)}`,
    maxAgeSeconds: Math.max(0, Math.round((exp - now) / 1000)),
  };
}

/** Whether the token was issued for this link and its current password. */
export function isUploadLinkTokenValid(
  token: string,
  link: { id: string; passwordHash: string }
): boolean {
  const claims = readSigned(token) as UploadLinkClaims | null;
  return (
    claims?.k === "upload" &&
    claims.lid === link.id &&
    claims.pwfp === passwordFingerprint(link.passwordHash) &&
    typeof claims.exp === "number" &&
    claims.exp >= Date.now()
  );
}
