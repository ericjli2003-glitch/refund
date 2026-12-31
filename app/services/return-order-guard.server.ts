import type { Prisma } from "@prisma/client";
import { ShopperError } from "./shopper-error.server";
import prisma from "../db.server";
import { merchantLabel } from "./merchant-label.server";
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

// Several units on one line look the same, so a repeated request after a lost
// reply would quietly quote the next unit. Say what was just refunded.
export async function earlierRefundNote(
  shop: string,
  orders: Array<{
    orderId: string;
    orderName: string;
    items: Array<{ lineItemId: string; title: string }>;
  }>,
) {
  const rows = await prisma.agentReturn.findMany({
    where: {
      shop,
      orderId: { in: orders.map(({ orderId }) => orderId) },
      refundId: { not: null },
      OR: [
        {
          status: { in: ["REFUND_SUBMITTED", "REFUND_RECORDED"] },
          refundStatus: "SUCCESS",
        },
        { status: "RESOLVED" },
      ],
      updatedAt: { gt: new Date(Date.now() - 86_400_000) },
    },
    select: { orderId: true, requestedLineItems: true, refundStatus: true },
  });
  // The store can settle a refund that failed, so don't call that one issued.
  const paid = rows.every((row) => row.refundStatus === "SUCCESS");
  const again = orders.flatMap((order) =>
    order.items
      .filter(({ lineItemId }) =>
        rows.some(
          (row) =>
            row.orderId === order.orderId &&
            Array.isArray(row.requestedLineItems) &&
            row.requestedLineItems.some(
              (item) => item && typeof item === "object" && !Array.isArray(item) &&
                item.lineItemId === lineItemId,
            ),
        ),
      )
      .map(({ title }) => `${merchantLabel(title)} on order ${merchantLabel(order.orderName)}`),
  );
  return again.length
    ? `${paid ? "A refund was already issued" : "The store already settled an earlier return"} for ${again.join(", ")}. This quote is for another one. Say so and ask whether they want to return one more. `
    : "";
}

// A shopper who lists everything, or an order by number, isn't quoting yet, so
// tell the assistant what was just sent back before they pick its twin.
export async function recentReturnsNote(
  shop: string,
  orders: Array<{
    id: string;
    name: string;
    lineItems?: { nodes: Array<{ id: string; presentmentTitle: string }> };
  }>,
) {
  const rows = await prisma.agentReturn.findMany({
    where: {
      shop,
      orderId: { in: orders.map(({ id }) => id) },
      returnId: { not: null },
      createdAt: { gt: new Date(Date.now() - 86_400_000) },
      AND: [
        { OR: [{ status: { notIn: ["NOT_SUBMITTED", "RESOLVED"] } }, { refundId: { not: null } }] },
        // Turned down or called off: nothing is on its way back.
        { OR: [{ returnStatus: null }, { returnStatus: { notIn: ["DECLINED", "CANCELLED", "CANCELED"] } }] },
      ],
    },
    select: { orderId: true, requestedLineItems: true },
  });
  const sent = orders.flatMap((order) =>
    (order.lineItems?.nodes ?? [])
      .filter(({ id }) =>
        rows.some(
          (row) =>
            row.orderId === order.id &&
            Array.isArray(row.requestedLineItems) &&
            row.requestedLineItems.some(
              (item) => item && typeof item === "object" && !Array.isArray(item) &&
                item.lineItemId === id,
            ),
        ),
      )
      .map(({ presentmentTitle }) =>
        `${merchantLabel(presentmentTitle)} on order ${merchantLabel(order.name)}`),
  );
  return sent.length
    ? `A return was already sent in for ${sent.slice(0, 5).join(", ")}${sent.length > 5 ? " and more" : ""} in the last day.`
    : "";
}
