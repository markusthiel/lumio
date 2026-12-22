/**
 * Lumio API — CLI: print-payments-reconcile
 *
 * Checks every print order with an online payment that Lumio has no charge
 * for against Stripe, including orders that are already closed. Meant to be
 * run once after the update that made the payment webhooks work, and after
 * a longer webhook outage. Waiting orders are also checked by the API every
 * six hours; this covers the closed ones too.
 *
 * It records payments that arrived, cancels PaymentIntents that are still
 * open on closed orders and never refunds anything. Safe to run again.
 *
 *   docker compose exec api npm run print-payments-reconcile
 */
import { exit } from "node:process";
import { prisma } from "../db.js";
import { config } from "../config.js";
import { reconcileOrderPayment } from "../services/print/payment-reconcile.js";

async function main(): Promise<void> {
  if (!config.STRIPE_SECRET_KEY) {
    console.error("STRIPE_SECRET_KEY not configured");
    exit(1);
  }
  const orders = await prisma.printOrder.findMany({
    where: {
      stripePaymentIntentId: { not: null },
      stripeChargeId: null,
      // Refunds the studio recorded as made elsewhere are settled.
      refundMethod: null,
    },
    select: { id: true, orderNumber: true, status: true },
    orderBy: { createdAt: "asc" },
  });
  const counts: Record<string, number> = {};
  for (const o of orders) {
    let outcome: string;
    try {
      outcome = await reconcileOrderPayment(o.id);
    } catch (err) {
      outcome = "failed";
      console.error(`${o.orderNumber}: ${err instanceof Error ? err.message : err}`);
    }
    counts[outcome] = (counts[outcome] ?? 0) + 1;
    if (!["open", "unchanged", "failed"].includes(outcome)) {
      console.log(`${o.orderNumber} (${o.status}): ${outcome}`);
    }
  }
  console.log(`\n${orders.length} orders checked`, counts);
  if (counts.late_payment) {
    console.log(
      "late_payment: paid online although the order was closed or already paid. " +
        "The studio gets a mail and can refund it in the order. For an order " +
        "marked as paid by hand this is usually its normal, single payment: " +
        "refund it only if the customer really paid twice."
    );
  }
  if (counts.unreachable) {
    console.log(
      "unreachable: Stripe does not know the payment, or this key has no " +
        "access to the studio's account (test/live keys, closed account)."
    );
  }
}

main()
  .then(() => exit(0))
  .catch((err) => {
    console.error("Reconcile failed:", err);
    exit(1);
  });
