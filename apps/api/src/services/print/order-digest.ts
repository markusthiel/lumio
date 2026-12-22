import { config } from "../../config.js";
import { prisma } from "../../db.js";
import { normalizeLocale } from "../mail-i18n.js";
import { tmplPrintOrderDigestStudio } from "../mail-print.js";
import { sendMail } from "../mail.js";
import { studioNotifyEnabled } from "../notifications.js";
import { tenantMailBranding } from "../notifier.js";
import { sendOrderMails } from "./orders.js";

/** Orders listed in one mail; the subject has the full number. */
const DIGEST_ORDERS = 50;

/** One mail to the studio for the orders of a gallery that waited for the
 *  cooldown, see createOrder(). */
export async function mailWaitingOrders(ids: string[]): Promise<void> {
  const where = { id: { in: ids } };
  const orders = await prisma.printOrder.findMany({
    where,
    orderBy: { createdAt: "asc" },
    take: DIGEST_ORDERS,
    select: {
      id: true,
      tenantId: true,
      orderNumber: true,
      guestName: true,
      totalCents: true,
      currency: true,
    },
  });
  if (orders.length === 0) return;
  const [first] = orders;
  if (orders.length === 1) {
    await sendOrderMails(first.id, "created_studio");
    return;
  }
  const owner = await prisma.user.findFirst({
    where: { tenantId: first.tenantId, role: "owner", status: "active" },
    select: { email: true, locale: true },
    orderBy: { createdAt: "asc" },
  });
  if (!owner || !(await studioNotifyEnabled(first.tenantId, "print_order"))) return;
  await sendMail({
    to: owner.email,
    ...tmplPrintOrderDigestStudio({
      orders,
      total: await prisma.printOrder.count({ where }),
      baseUrl: config.PUBLIC_URL,
      branding: await tenantMailBranding(first.tenantId),
      locale: normalizeLocale(owner.locale),
    }),
  });
}
