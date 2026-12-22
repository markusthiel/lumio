import { prisma } from "../../db.js";

/**
 * Records that a mail about an order goes out. False = it is already
 * recorded, do not send. The lock on the order makes API nodes and requests
 * that get here at the same time wait for each other; without it both could
 * find no marker.
 */
export async function claimOrderMail(
  orderId: string,
  marker: string,
  data: Record<string, unknown> = {}
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM print_orders WHERE id = ${orderId}::uuid FOR UPDATE`;
    const existing = await tx.printOrderEvent.findFirst({
      where: { printOrderId: orderId, eventType: marker },
      select: { id: true },
    });
    if (existing) return false;
    await tx.printOrderEvent.create({
      data: {
        printOrderId: orderId,
        eventType: marker,
        actor: "system",
        data: data as never,
      },
    });
    return true;
  });
}
