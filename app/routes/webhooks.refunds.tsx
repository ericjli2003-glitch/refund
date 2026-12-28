import type { ActionFunctionArgs } from "react-router";

import prisma from "../db.server";
import { adminFor } from "../services/shopify-admin.server";
import {
  conflictsWithReceipt,
  HiddenOrderError,
  orderRefunds,
  recordRefund,
} from "../services/shopify-refund-recovery.server";
import { authenticate } from "../shopify.server";
import { processWebhookOnce } from "../services/webhook-reconciliation.server";
import { refundPaymentStatus } from "../refund-status";
import type { RequestedItem } from "../services/return-guards.server";
import { flagFundedRefundConflicts } from "../services/funded-entitlements.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { payload, shop, topic, webhookId } =
    await authenticate.webhook(request);
  const refundId =
    typeof payload.admin_graphql_api_id === "string"
      ? payload.admin_graphql_api_id
      : null;
  const paymentStatus = refundPaymentStatus(
    Array.isArray(payload.transactions)
      ? payload.transactions.map((item: { kind?: string; status?: string }) => ({
          kind: typeof item.kind === "string" ? item.kind : "",
          status: typeof item.status === "string" ? item.status : "",
        }))
      : [],
  );

  // A refunds/create delivery can beat our post-mutation read, or be the
  // only evidence of a lost response. Resolve the link and amount from
  // Shopify outside the receipt transaction. Never match on order alone.
  const orderId = shopifyId("Order", payload.order_id);
  const returnId = shopifyId("Return", payload.return?.admin_graphql_api_id ?? payload.return?.id ?? payload.return_id);
  const candidate = refundId && (orderId || returnId)
    ? await prisma.agentReturn.findFirst({
        where: {
          shop, refundId: null, status: { not: "RESOLVED" },
          ...(orderId ? { orderId } : {}),
          returnId: returnId ?? { not: null },
        },
        select: { orderId: true },
      }) : null;
  let hidden: string | null = null;
  const client = candidate ? await adminFor(shop) : null;
  const refund =
    candidate && client
      ? (
          await orderRefunds(client, candidate.orderId).catch(
            (error: unknown) => {
              if (!(error instanceof HiddenOrderError)) throw error;
              hidden = error.message;
              return [];
            },
          )
        ).find((entry) => entry.id === refundId)
      : null;
  if (candidate && !refund) {
    // This event proves money moved for the return even if the list is late.
    if (returnId)
      await prisma.agentReturn.updateMany({
        where: {
          shop,
          returnId,
          refundId: null,
          status: { not: "RESOLVED" },
          returnStatus: "OPEN",
        },
        data: { returnStatus: "PROCESSED" },
      });
    // Do not acknowledge a listing lag as a completed reconciliation.
    if (!hidden) return new Response(null, { status: 503 });
  }
  // A refund made on the order page: let the merchant resolve a waiting return.
  if (candidate && client && !returnId && (hidden || !refund?.return)) {
    const waiting = await prisma.agentReturn.findMany({
      where: {
        shop,
        orderId: candidate.orderId,
        status: "AWAITING_ITEM",
        refundId: null,
      },
    });
    for (const row of waiting)
      if (
        hidden ||
        (!(Date.parse(refund!.createdAt) < row.createdAt.getTime() - 1000) &&
          (await conflictsWithReceipt(
            client,
            refundId!,
            row.requestedLineItems as RequestedItem[],
          )) !== false)
      )
        await prisma.agentReturn.updateMany({
          where: { id: row.id, status: "AWAITING_ITEM", refundId: null },
          data: {
            failureReason:
              hidden ??
              "This order was refunded in Shopify after the customer's request. If that covered this return, choose Resolved in Shopify.",
          },
        });
  }

  await processWebhookOnce({
    webhookId,
    shop,
    topic: String(topic),
    process: async (transaction) => {
      // Before anything else: a refund of units Gooper funded is a possible
      // double payment, whoever issued it. Recorded for review only.
      await flagFundedRefundConflicts(transaction, shop, payload, refundId);
      if (!refundId) return;
      if (candidate && refund?.return?.id) {
        const match = await transaction.agentReturn.findFirst({
          where: { shop, orderId: candidate.orderId, returnId: refund.return.id, refundId: null },
        });
        if (match) await recordRefund(match.id, refund, match, transaction, paymentStatus);
      }
      await transaction.agentReturn.updateMany({
        where: {
          shop,
          refundId,
          // A record-creation event must not clear a failed payment or a
          // cancelled return, nor regress stronger payment evidence.
          ...(paymentStatus === "FAILED" ? { status: { not: "RESOLVED" } } : {
            status: { in: ["REFUND_SUBMITTED", "REFUND_RECORDED"] },
            OR: [
              { refundStatus: null },
              { refundStatus: { notIn: paymentStatus === "UNKNOWN"
                ? ["SUCCESS", "FAILED", "PENDING", "MISMATCH"] : ["SUCCESS", "FAILED", "MISMATCH"] } },
            ],
          }),
        },
        data: {
          status: paymentStatus === "FAILED" ? "NEEDS_ATTENTION" : "REFUND_RECORDED",
          refundStatus: paymentStatus,
          ...(paymentStatus === "FAILED" ? {
            archivedAt: null,
            failureReason: "Shopify reported a failed refund transaction. Check all payments before retrying; part of the refund may have succeeded.",
          } : {}),
        },
      });
    },
  });

  return new Response();
};

function shopifyId(type: string, value: unknown) {
  if (typeof value === "number" && !Number.isSafeInteger(value)) return null;
  if (typeof value !== "number" && typeof value !== "string") return null;
  const prefix = `gid://shopify/${type}/`;
  const number = String(value).replace(prefix, "");
  return /^\d+$/.test(number) ? prefix + number : null;
}
