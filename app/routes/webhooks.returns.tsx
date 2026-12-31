import type { ActionFunctionArgs } from "react-router";

import { authenticate } from "../shopify.server";
import { processWebhookOnce } from "../services/webhook-reconciliation.server";
import { flagFundedReturnChanges } from "../services/funded-shopify-return.server";

const returnStatusByTopic: Record<string, string> = {
  RETURNS_REQUEST: "REQUESTED",
  RETURNS_APPROVE: "OPEN",
  RETURNS_CANCEL: "CANCELLED",
  RETURNS_CLOSE: "CLOSED",
  RETURNS_DECLINE: "DECLINED",
  RETURNS_PROCESS: "PROCESSED",
  RETURNS_REOPEN: "OPEN",
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { payload, shop, topic, webhookId } =
    await authenticate.webhook(request);
  const normalizedTopic = String(topic);
  const returnId =
    typeof payload.admin_graphql_api_id === "string"
      ? payload.admin_graphql_api_id
      : null;
  const returnStatus =
    returnStatusByTopic[normalizedTopic] ??
    (typeof payload.status === "string" ? payload.status.toUpperCase() : null);

  await processWebhookOnce({
    webhookId,
    shop,
    topic: normalizedTopic,
    process: async (transaction) => {
      if (!returnId || !returnStatus) return;

      // A Gooper-funded return changed outside Gooper: record it for review.
      await flagFundedReturnChanges(transaction, shop, returnId, returnStatus);

      const terminalFailure = ["CANCELLED", "DECLINED"].includes(returnStatus);
      const finished = ["PROCESSED", "CLOSED"].includes(returnStatus);
      const blocked = ["CANCELLED", "DECLINED"];
      if (!terminalFailure && !finished) blocked.push("PROCESSED", "CLOSED");
      if (returnStatus === "REQUESTED") blocked.push("OPEN");
      // Processed may mean paid or exchanged. Closing must not hide that.
      if (returnStatus === "CLOSED") blocked.push("PROCESSED");
      // Newer lifecycle states win over delayed deliveries. A finished
      // return during approval must not turn back into a waiting return.
      if (finished)
        await transaction.agentReturn.updateMany({
          where: {
            shop, returnId, refundId: null, refundAttemptedAt: null,
            status: { in: ["RETURN_REQUESTED", "RETURN_OPEN", "AWAITING_ITEM", "RETRYING", "RECEIVING"] },
          },
          data: {
            status: "NEEDS_ATTENTION",
            failureReason: "Shopify processed this return outside Gooper.io. Check payments and stock in Shopify.",
          },
        });
      await transaction.agentReturn.updateMany({
        where: {
          shop, returnId, status: { not: "RESOLVED" },
          OR: [{ returnStatus: null }, { returnStatus: { notIn: blocked } }],
        },
        data: {
          returnStatus,
          ...(terminalFailure ? {
            status: "NEEDS_ATTENTION", archivedAt: null,
            failureReason: `Shopify marked the return ${returnStatus.toLowerCase()}.`,
          } : {}),
        },
      });
    },
  });

  return new Response();
};
