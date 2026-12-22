/**
 * Lumio API — Print-Order-Mail-Sweeper
 *
 * Findet 'paid'-Orders fuer die noch keine Bestaetigungsmail
 * verschickt wurde und versendet sie. Laeuft alle 30 Sekunden.
 *
 * Warum diese Loesung statt direkter Mail im Worker:
 *   - Stripe-Webhook trifft den Python-Worker (Celery), der hat keine
 *     TS-Mail-Templates.
 *   - Wir koennten Internal-HTTP-Aufrufe machen, aber das fuegt Failure-
 *     Modes hinzu (Network, Auth-Tokens, etc.).
 *   - Pragmatisch: Worker setzt status='paid' + 'mark_paid'-Event mit
 *     {trigger:'webhook'}. Sweeper sucht solche Orders und versendet
 *     anschliessend. Idempotent durch 'mails_sent_paid'-Event-Marker.
 *
 * offline_invoice orders no longer get an inline mail from createOrder()
 * (they now start 'pending_payment' like every other order) — their
 * mail fires from transitionOrder()'s 'mark_paid' branch instead, once
 * staff confirm the payment there. That branch sets the
 * mails_sent_paid marker itself, so the sweeper skips those orders too.
 * The sweeper's only remaining job is the Stripe-webhook path below,
 * which bypasses transitionOrder() entirely.
 */
import { prisma } from "../db.js";
import { logger } from "../logger.js";

const TICK_INTERVAL_MS = 30_000;
const STARTUP_DELAY_MS = 10_000;
let _interval: NodeJS.Timeout | null = null;

/** Finds paid orders with no 'mails_sent_paid' event yet — in practice
 *  only Stripe-webhook-triggered ones, since every other path to 'paid'
 *  (transitionOrder()'s mark_paid branch) sets that marker itself — and
 *  orders that were paid although they were no longer waiting for it. */
export async function runOnce(): Promise<void> {
  const dayAgo = new Date(Date.now() - 24 * 60 * 60_000);
  // Kandidaten: paid Orders ohne mails_sent_paid Event, innerhalb des
  // 5s-24h-Fensters unten. Kein zusaetzlicher Filter auf ein
  // mark_paid-Event noetig — status='paid' allein reicht schon als
  // Kandidatenkriterium, das Marker-Event ist die einzige Bedingung,
  // die eine Order hier ausschliesst. Wir limitieren auf wenige pro
  // Tick um bei Backlog nicht zu fluten.
  const paid = await prisma.printOrder.findMany({
    where: {
      status: "paid",
      paidAt: {
        // Nicht aelter als 24h (sonst war es manuell paid + wir wuerden
        // alte Orders re-mailen). Mindestens 5s alt damit der Status
        // sicher committed ist.
        lt: new Date(Date.now() - 5_000),
        gt: dayAgo,
      },
      events: {
        // An order that was already paid when the online payment arrived
        // gets the late-payment mail instead.
        none: { eventType: { in: ["mails_sent_paid", "late_payment"] } },
      },
    },
    take: 10,
    select: { id: true },
  });
  const late = await prisma.printOrder.findMany({
    where: {
      stripeChargeId: { not: null },
      refundMethod: null,
      updatedAt: { gt: dayAgo },
      events: {
        some: { eventType: "late_payment" },
        none: { eventType: "mails_sent_late_payment" },
      },
    },
    take: 10,
    select: { id: true },
  });

  for (const c of paid) await sendOnce(c.id, "paid", "mails_sent_paid");
  for (const c of late) {
    await sendOnce(c.id, "late_payment", "mails_sent_late_payment");
  }
}

async function sendOnce(
  orderId: string,
  trigger: "paid" | "late_payment",
  marker: string
): Promise<void> {
  try {
    // Atomarer Lock via Insert mit unique-constraint-Fallback:
    // wir versuchen das Marker-Event einzufuegen. Falls schon
    // jemand parallel das gemacht hat (zweite Sweeper-Instanz),
    // brechen wir ab.
    // Da PrintOrderEvent kein unique-Constraint hat, machen wir
    // optimistic concurrency: Insert + danach Re-Check.
    const claimed = await prisma.$transaction(async (tx) => {
      const existingMarker = await tx.printOrderEvent.findFirst({
        where: { printOrderId: orderId, eventType: marker },
        select: { id: true },
      });
      if (existingMarker) return false; // bereits versendet

      await tx.printOrderEvent.create({
        data: {
          printOrderId: orderId,
          eventType: marker,
          actor: "system",
          data: { sweeper: true } as never,
        },
      });
      return true;
    });
    if (!claimed) return;

    // Marker gesetzt — Mails versenden. Lazy-Import um Zirkular-
    // Imports zu vermeiden.
    const { sendOrderMails } = await import("./print/orders.js");
    await sendOrderMails(orderId, trigger);
    logger.info({ orderId, trigger }, "print.mail_sweeper.sent_mails");
  } catch (err) {
    logger.warn({ err, orderId, trigger }, "print.mail_sweeper.send_failed");
  }
}

export function startPrintOrderMailSweeper(): void {
  if (_interval) return;
  setTimeout(() => {
    void runOnce();
  }, STARTUP_DELAY_MS);
  _interval = setInterval(() => {
    void runOnce();
  }, TICK_INTERVAL_MS);
  logger.info({ intervalMs: TICK_INTERVAL_MS }, "print.mail_sweeper.started");
}

export function stopPrintOrderMailSweeper(): void {
  if (_interval) {
    clearInterval(_interval);
    _interval = null;
  }
}
