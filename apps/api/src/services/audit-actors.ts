/**
 * Lumio API — names for the actors of audit events.
 *
 * Events only store ids. Looked up when the log is read, so a deleted person
 * has no name in it any more.
 */
import { prisma } from "../db.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Actor {
  tenantId?: string | null;
  actorType: string;
  actorId: string | null;
}

/**
 * Names by actor id. With a tenantId (the log of a studio) people, visitors
 * and customers of that studio, and no super admins: it sees that the operator
 * was there, not who. Without one (the super admin's log) users and super
 * admins only: who the clients of a studio are is not the operator's business.
 */
export async function actorNames(
  events: Actor[],
  tenantId?: string
): Promise<Map<string, string>> {
  const ids = (type: string) => [
    ...new Set(
      events
        .filter((e) => e.actorType === type && e.actorId && UUID.test(e.actorId))
        .map((e) => e.actorId!)
    ),
  ];
  const [users, links, customers, admins] = [
    ids("user"),
    tenantId ? ids("access") : [],
    tenantId ? ids("customer") : [],
    tenantId ? [] : ids("super_admin"),
  ];
  const names = new Map<string, string>();
  await Promise.all([
    users.length > 0 &&
      prisma.user
        .findMany({
          where: { id: { in: users }, ...(tenantId && { tenantId }) },
          select: { id: true, name: true, email: true },
        })
        .then((rows) => rows.forEach((u) => names.set(u.id, u.name || u.email))),
    links.length > 0 &&
      prisma.galleryAccess
        .findMany({
          where: { id: { in: links }, gallery: { tenantId } },
          select: { id: true, label: true },
        })
        .then((rows) => rows.forEach((a) => names.set(a.id, a.label))),
    customers.length > 0 &&
      prisma.customer
        .findMany({
          where: { id: { in: customers }, tenantId },
          select: { id: true, name: true, email: true },
        })
        .then((rows) => rows.forEach((c) => names.set(c.id, c.name || c.email))),
    admins.length > 0 &&
      prisma.superAdmin
        .findMany({
          where: { id: { in: admins } },
          select: { id: true, displayName: true, email: true },
        })
        .then((rows) => rows.forEach((a) => names.set(a.id, a.displayName || a.email))),
  ]);
  return names;
}
