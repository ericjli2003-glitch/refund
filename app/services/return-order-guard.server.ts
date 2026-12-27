import type { Prisma } from "@prisma/client";
import { ShopperError } from "./shopper-error.server";
import prisma from "../db.server";
import { lockFunding } from "./funded-entitlements.server";

// Funding and ordinary returns reserve the same units. Only hold the lock for
// the check and the durable reservation, never across Shopify/Wix writes.
export function withReturnOrderLock<T>(
  shop: string,
  orderId: string,
  work: (transaction: Prisma.TransactionClient) => Promise<T>,
) {
  return prisma.$transaction(async (transaction) => {
    await lockFunding(transaction, shop, orderId);
    return work(transaction);
  });
}

// One unresolved request holds the whole line, even when another unit is
// available. A quote from before settlement cannot stand for a second unit.
export async function assertNoUnresolvedReturn(
  shop: string,
  orderId: string,
  items: { lineItemId: string }[],
  ignoreRecordId?: string,
  quotedAt?: Date,
  client: Prisma.TransactionClient = prisma,
) {
  const rows = await client.agentReturn.findMany({
    where: { shop, orderId, status: { not: "NOT_SUBMITTED" } },
    select: {
      id: true,
      requestedLineItems: true,
      status: true,
      refundStatus: true,
      refundId: true,
      updatedAt: true,
    },
  });
  const lines = new Set(items.map((item) => item.lineItemId));
  for (const row of rows) {
    if (row.id === ignoreRecordId) continue;
    const settled =
      row.status === "RESOLVED" ||
      (["REFUND_SUBMITTED", "REFUND_RECORDED"].includes(row.status) &&
        row.refundId &&
        row.refundStatus === "SUCCESS");
    if (settled && (!quotedAt || row.updatedAt < quotedAt)) continue;
    const stored = row.requestedLineItems;
    if (
      Array.isArray(stored) &&
      stored.length &&
      stored.every(
        (item) =>
          item &&
          typeof item === "object" &&
          !Array.isArray(item) &&
          typeof item.lineItemId === "string" &&
          !lines.has(item.lineItemId),
      )
    )
      continue;
    throw new ShopperError(
      settled
        ? "Another return for this item changed since the quote. Check its status before requesting a new quote."
        : "A return for this item is already in progress or needs review. Check its status or contact the store before starting another return.",
    );
  }
}
