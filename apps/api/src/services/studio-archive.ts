/**
 * Lumio API — is a studio offline because of the billing archive?
 *
 * Only the read side; services/billing-archive.ts runs the lifecycle.
 */
import { config } from "../config.js";
import { prisma } from "../db.js";

/**
 * Whether the studio's galleries, pages, upload links and customer portal are
 * offline because its subscription ended long ago. Always false without
 * billing. Pass the studio the gallery, page or link belongs to, not the one
 * the request host resolves to.
 *
 * archivedSince alone does not mean "archived": a studio that has paid again
 * can keep the old flag for a while (clearStaleArchives). The archive has to
 * belong to the current read-only phase, the same condition as for the purge.
 */
export async function isStudioArchived(tenantId: string): Promise<boolean> {
  if (!config.BILLING_ENABLED) return false;
  const sub = await prisma.billingSubscription.findUnique({
    where: { tenantId },
    select: { readOnlySince: true, archivedSince: true },
  });
  if (!sub?.readOnlySince || !sub.archivedSince) return false;
  return sub.archivedSince >= sub.readOnlySince;
}
