/**
 * Lumio API — Mails an Dritte erst nach abgeschlossenem Checkout
 *
 * Self-Service-Signups bekommen sofort ein aktives Studio, auch wenn der
 * Stripe-Checkout abgebrochen wird (kartenlose Trial). Damit liesse sich
 * Lumios Mailversand anonym fuer Einladungen an beliebige Adressen nutzen.
 *
 * Deshalb: Mails an Adressen AUSSERHALB des Studios (Galerie-Einladungen,
 * Team-Einladungen) erst, wenn eine Karte hinterlegt ist
 * (stripeSubscriptionId gesetzt). Alles andere — Galerien anlegen, Links
 * teilen und selbst weitergeben — bleibt in der Trial voll nutzbar.
 *
 * Nicht betroffen:
 *   - Self-Host / Billing aus (kein Stripe): immer erlaubt
 *   - vom Super-Admin angelegte bzw. comped Tenants
 *   - Tenants ohne Subscription-Zeile
 */
import { prisma } from "../db.js";
import { isStripeEnabled } from "./stripe-client.js";

export const CHECKOUT_REQUIRED_ERROR = {
  error: "checkout_required",
  message:
    "Einladungs-Mails kannst du verschicken, sobald dein Abo mit Zahlungsmethode " +
    "eingerichtet ist (Konto → Plan & Speicher). Bis dahin kannst du den Link " +
    "kopieren und selbst weitergeben.",
} as const;

/** true = Tenant darf Mails an externe Adressen ausloesen. */
export async function canSendExternalMail(tenantId: string): Promise<boolean> {
  if (!isStripeEnabled()) return true;
  const sub = await prisma.billingSubscription.findUnique({
    where: { tenantId },
    select: { status: true, stripeSubscriptionId: true, comped: true },
  });
  if (!sub) return true;
  if (sub.comped) return true;
  if (sub.stripeSubscriptionId) return true;
  // Kartenlose Trial aus dem Self-Service-Signup
  return sub.status !== "trialing";
}
