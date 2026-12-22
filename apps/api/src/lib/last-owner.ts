/**
 * A studio always keeps at least one active owner. Without one, nobody in the
 * studio can manage the team or the subscription any more.
 *
 * Every route that changes a user's role or status, or deletes a user, runs in
 * one transaction in this order:
 *
 *   1. lockTenant()       — such changes in one studio run one after another
 *   2. re-read the user   — a value from before the lock may be outdated
 *   3. removesLastOwner()
 *   4. write
 *
 * The tenant row is the only lock taken up front. It is enough, because every
 * such change takes it first. NO KEY: rows that only reference the tenant
 * (events, galleries, …) can still be inserted meanwhile.
 */
import type { Prisma } from "@prisma/client";

type OwnerState = { role: string; status: string };

const isActiveOwner = (u: OwnerState) => u.role === "owner" && u.status === "active";

export async function lockTenant(tx: Prisma.TransactionClient, tenantId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM "tenants" WHERE "id" = ${tenantId}::uuid FOR NO KEY UPDATE`;
}

/** Would `change` (null = delete the user) leave the studio without an active
 *  owner? A user who is not an active owner now cannot be the last one. */
export async function removesLastOwner(
  tx: Prisma.TransactionClient,
  user: OwnerState & { id: string; tenantId: string },
  change: Partial<OwnerState> | null
): Promise<boolean> {
  if (!isActiveOwner(user)) return false;
  if (
    change &&
    isActiveOwner({ role: change.role ?? user.role, status: change.status ?? user.status })
  ) {
    return false;
  }
  const others = await tx.user.count({
    where: { tenantId: user.tenantId, role: "owner", status: "active", id: { not: user.id } },
  });
  return others === 0;
}
