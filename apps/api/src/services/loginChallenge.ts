/**
 * Lumio API — Login Challenge Tokens
 *
 * Wenn 2FA aktiv ist, wird der Login-Flow zweistufig:
 *   1. POST /auth/login  → liefert challenge token (1 Min TTL)
 *   2. POST /auth/login/totp → verifiziert TOTP + Challenge, gibt Session
 *
 * Der Challenge bindet:
 *   - userId (welcher User darf den TOTP einlösen)
 *   - ipAddress (gegen einfaches Diebstahl-Replay)
 *   - userAgentHash (gegen einfaches Diebstahl-Replay)
 *   - exp (kurzlebig)
 *   - the password it was issued for (studio login), so that it is void
 *     after a password change
 *
 * HMAC über config.SESSION_SECRET — gleiche Strategie wie Visitor-Cookies.
 */
import { createHmac, timingSafeEqual, createHash } from "node:crypto";
import { config } from "../config.js";

const CHALLENGE_TTL_MS = 60 * 1000;

/** Wofür die Challenge gilt. "user" = Studio-Login, "super" = Super-Admin-
 *  Login (#85). Eine Challenge des einen Scopes wird vom anderen nie
 *  akzeptiert. Alte Challenges ohne scp gelten als "user". */
export type ChallengeScope = "user" | "super";

export interface ChallengeClaims {
  uid: string;
  scp?: ChallengeScope;
  ipHash: string;
  uaHash: string;
  pwHash?: string;
  exp: number;
}

function sign(payload: string): string {
  return createHmac("sha256", config.SESSION_SECRET)
    .update(payload)
    .digest("base64url");
}

function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("base64url").slice(0, 16);
}

/** Keyed, because the client can read the claims. */
function passwordFingerprint(passwordHash: string): string {
  return sign(`password:${passwordHash}`);
}

/** Was the challenge issued for the password that is current now? */
export function challengeMatchesPassword(
  claims: ChallengeClaims,
  passwordHash: string
): boolean {
  return claims.pwHash === passwordFingerprint(passwordHash);
}

export function createLoginChallenge(opts: {
  userId: string;
  passwordHash?: string;
  ipAddress: string;
  userAgent: string | null;
  scope?: ChallengeScope;
}): string {
  const claims: ChallengeClaims = {
    uid: opts.userId,
    ...(opts.scope === "super" ? { scp: "super" as const } : {}),
    ipHash: fingerprint(opts.ipAddress),
    uaHash: fingerprint(opts.userAgent ?? ""),
    ...(opts.passwordHash
      ? { pwHash: passwordFingerprint(opts.passwordHash) }
      : {}),
    exp: Date.now() + CHALLENGE_TTL_MS,
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const sig = sign(payload);
  return `${payload}.${sig}`;
}

export function verifyLoginChallenge(
  challenge: string,
  ctx: { ipAddress: string; userAgent: string | null; scope?: ChallengeScope }
): ChallengeClaims | null {
  if (!challenge || !challenge.includes(".")) return null;
  const [payload, sig] = challenge.split(".");
  if (!payload || !sig) return null;

  const expected = sign(payload);
  if (
    expected.length !== sig.length ||
    !timingSafeEqual(Buffer.from(expected), Buffer.from(sig))
  ) {
    return null;
  }

  let claims: ChallengeClaims;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof claims.exp !== "number" || claims.exp < Date.now()) return null;
  if ((claims.scp ?? "user") !== (ctx.scope ?? "user")) return null;

  // Bindings prüfen — bewusst nicht zu hart (mobile IP wechselt ständig),
  // wir vergleichen nur die fingerprints. Wenn beide stimmen, ist's
  // mit hoher Wahrscheinlichkeit dieselbe Session.
  if (fingerprint(ctx.ipAddress) !== claims.ipHash) return null;
  if (fingerprint(ctx.userAgent ?? "") !== claims.uaHash) return null;

  return claims;
}
