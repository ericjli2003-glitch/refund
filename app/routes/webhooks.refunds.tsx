import type { ActionFunctionArgs } from "react-router";

import prisma from "../db.server";
import { adminFor } from "../services/shopify-admin.server";
import { orderRefunds, recordRefund } from "../services/shopify-refund-recovery.server";
import { authenticate } from "../shopify.server";
import { processWebhookOnce } from "../services/webhook-reconciliation.server";
import { refundPaymentStatus } from "../refund-status";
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
  const refund = candidate
    ? (await orderRefunds(await adminFor(shop), candidate.orderId)).find((entry) => entry.id === refundId)
    : null;
  // Do not acknowledge a listing lag as a completed reconciliation.
  if (candidate && !refund) return new Response(null, { status: 503 });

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
