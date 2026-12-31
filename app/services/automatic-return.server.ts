import { refusedReturn, ShopperError } from "./shopper-error.server";
import { effectivePolicy } from "./order-window.server";
import type { AgentReturn, Prisma } from "@prisma/client";

import prisma from "../db.server";
import { assertNotFunded } from "./funded-entitlements.server";
import { assertNoUnresolvedReturn, withReturnOrderLock } from "./return-order-guard.server";
import { assertOriginalPayment } from "./original-payment-eligibility.server";
import { conflictsWithReceipt, discoverReturn, orderRefunds, recordRefund } from "./shopify-refund-recovery.server";
import {
  CustomerAccountApiError,
  customerAccountGraphql,
} from "./customer-account.server";
import { customerIdentityHashes } from "./customer-security.server";
import { adminData, adminFor, ShopifyThrottleError, type AdminGraphql } from "./shopify-admin.server";
import {
  calculateVerifiedReturn,
  requestVerifiedReturn,
  verifiedCustomerOrders,
  type CustomerAccess,
} from "./verified-customer-returns.server";
import {
  hasDuplicateLineItems,
  moneyAmountsMatch,
  moneyIsAbove,
  refundFromReturnTotal,
  ReturnNotCreatedError,
  sameReturnItems,
  type RequestedItem,
} from "./return-guards.server";
import {
  buildReturnProcessLineItems,
  resolveRestockLocation,
  type ReturnLineItemNode,
  type ReverseFulfillmentLineItemNode,
} from "./return-processing.server";
import { otherReturnReasonId } from "./return-reasons.server";
import {
  buildReturnApprovalVariables,
  buildReturnProcessTransactions,
  type SuggestedRefundTransaction,
} from "./shopify-inputs.server";
import { isWixStore } from "./store-platform.server";
import { wixApiFor } from "./wix/wix-client.server";
import {
  receiveWixReturn,
  retryWixReturn,
  wixReturnId,
  submitWixReturn,
} from "./wix/wix-return-flow.server";
import { calculateWixReturn, wixCustomerOrders } from "./wix/wix-returns.server";

export type { RequestedItem } from "./return-guards.server";
export { adminData, adminFor, type AdminGraphql } from "./shopify-admin.server";

export type Money = { amount: string; currencyCode: string };
type UserError = { field?: string[]; message: string };

// IMMEDIATE refunds when the customer confirms; ON_RECEIPT approves the
// return then and refunds once the merchant marks the item received.
export type RefundTiming = "IMMEDIATE" | "ON_RECEIPT";
export const refundTimingOf = (value: string | null | undefined): RefundTiming =>
  value === "ON_RECEIPT" ? "ON_RECEIPT" : "IMMEDIATE";

export type ReturnableOrder = {
  id: string;
  name: string;
  processedAt: string;
  taxesIncluded?: boolean;
  lineItems?: {
    nodes: {
      id: string;
      presentmentTitle: string;
      variantTitle?: string | null;
    }[];
    pageInfo?: { hasNextPage: boolean };
  };
  returnInformation: {
    nonReturnableSummary: { nonReturnableReasons: string[] } | null;
    returnableLineItems: {
      nodes: Array<{
        quantity: number;
        lineItem: {
          id: string;
          presentmentTitle: string;
          variantTitle?: string | null;
          currentTotalPrice: Money;
        };
      }>;
    };
  };
};

type CustomerOrdersResponse = {
  customer: {
    id: string;
    orders: { nodes: ReturnableOrder[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
  };
};

export type ReturnCalculation = {
  financialSummary: {
    returnTotalSet: { presentmentMoney: Money; shopMoney: Money };
    restockingFeeSubtotalSet?: { presentmentMoney: Money };
    returnShippingFeeSubtotalSet?: { presentmentMoney: Money };
  };
  returnLineItems: {
    nodes: Array<{ lineItem: { id: string }; quantity: number }>;
  };
};

type ReturnCalculationResponse = { returnCalculate: ReturnCalculation };

const CUSTOMER_ORDERS_QUERY = `#graphql
  query CustomerReturnableOrders($first: Int!, $after: String) {
    customer {
      id
      orders(first: $first, after: $after, sortKey: PROCESSED_AT, reverse: true) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          name
          processedAt
          lineItems(first:50) { nodes { id presentmentTitle variantTitle } pageInfo { hasNextPage } }
          returnInformation {
            nonReturnableSummary { nonReturnableReasons }
            returnableLineItems(first: 50) {
              nodes {
                lineItem {
                  id
                  presentmentTitle
                  variantTitle
                  currentTotalPrice { amount currencyCode }
                }
                quantity
              }
            }
          }
        }
      }
    }
  }
`;

// Fees come from the merchant's Shopify return rules and are already netted
// into returnTotalSet; the subtotals are requested only to show the customer.
const CALCULATE_RETURN_QUERY = `#graphql
  query CalculateCustomerReturn(
    $orderId: ID!
    $returnLineItems: [CalculateReturnLineItemInput!]!
  ) {
    returnCalculate(input: {
      orderId: $orderId
      returnLineItems: $returnLineItems
    }) {
      financialSummary {
        returnTotalSet {
          presentmentMoney { amount currencyCode }
          shopMoney { amount currencyCode }
        }
        restockingFeeSubtotalSet { presentmentMoney { amount currencyCode } }
        returnShippingFeeSubtotalSet { presentmentMoney { amount currencyCode } }
      }
      returnLineItems(first: 50) {
        nodes { lineItem { id } quantity }
      }
    }
  }
`;

const REQUEST_RETURN_MUTATION = `#graphql
  mutation RequestCustomerReturn(
    $orderId: ID!
    $requestedLineItems: [RequestedLineItemInput!]!
  ) {
    orderRequestReturn(
      orderId: $orderId
      requestedLineItems: $requestedLineItems
    ) {
      return { id status }
      userErrors { field message }
    }
  }
`;

const APPROVE_RETURN_MUTATION = `#graphql
  mutation ApproveReturnRequest($input: ReturnApproveRequestInput!) {
    returnApproveRequest(input: $input) {
      return { id status order { id } }
      userErrors { field message }
    }
  }
`;

const RETURN_STATUS_QUERY = `#graphql
  query ReturnStatusForRetry($returnId: ID!) {
    return(id: $returnId) {
      status
      order { id }
    }
  }
`;

// The order's fulfillment locations (restock resolution), the approved
// return's own line items (to check Shopify approved every confirmed item and
// quantity) and its reverse fulfillment order line items (what dispositions are
// allocated against). Return line items are the ReturnLineItemType interface;
// only verified ReturnLineItem nodes carry a fulfillment.
const RETURN_DETAILS_QUERY = `#graphql
  query ReturnDetailsForProcessing($returnId: ID!) {
    return(id: $returnId) {
      order {
        fulfillments(first: 25) {
          location { id }
        }
      }
      returnLineItems(first: 50) {
        nodes {
          ... on ReturnLineItem {
            id
            quantity
            fulfillmentLineItem { id lineItem { id } }
          }
        }
      }
      reverseFulfillmentOrders(first: 10) {
        nodes {
          lineItems(first: 50) {
            nodes {
              id
              totalQuantity
              fulfillmentLineItem { id lineItem { id } }
            }
          }
        }
      }
    }
  }
`;

// The return-level outcome accounts for the return's fees; an order-level
// refund suggestion would not, and would disagree with the fee-inclusive
// amount the customer confirmed. An invoice outcome (the customer owes money)
// selects no refund fields and fails closed.
const SUGGESTED_OUTCOME_QUERY = `#graphql
  query SuggestedReturnOutcome(
    $returnId: ID!
    $returnLineItems: [SuggestedOutcomeReturnLineItemInput!]!
  ) {
    return(id: $returnId) {
      exchangeLineItems(first: 1) { nodes { id } }
      suggestedFinancialOutcome(
        returnLineItems: $returnLineItems
        exchangeLineItems: []
      ) {
        financialTransfer {
          ... on RefundReturnOutcome {
            amount { presentmentMoney { amount currencyCode } }
            suggestedTransactions {
              amountSet { presentmentMoney { amount currencyCode } }
              gateway
              parentTransaction { id gateway manualPaymentGateway }
            }
          }
        }
      }
    }
  }
`;

const RETURN_PROCESS_MUTATION = `#graphql
  mutation ProcessAutomaticReturn($input: ReturnProcessInput!) {
    returnProcess(input: $input) {
      return { id status }
      userErrors { field message }
    }
  }
`;

const DISPOSE_MUTATION = `#graphql
  mutation ReceiveReturnedItems(
    $dispositionInputs: [ReverseFulfillmentOrderDisposeInput!]!
  ) {
    reverseFulfillmentOrderDispose(dispositionInputs: $dispositionInputs) {
      reverseFulfillmentOrderLineItems { id }
      userErrors { field message }
    }
  }
`;

function throwOnUserErrors(errors: UserError[], action: string) {
  if (!errors.length) return;
  throw new Error(
    `${action}: ${errors.map((error) => error.message).join("; ")}`,
  );
}

class RefundPausedError extends Error {
  constructor() {
    super(
      "Shopify was too busy to confirm the refund. If no refund appears, use Retry refund after five minutes.",
    );
  }
}

const errorText = (error: unknown, fallback: string) =>
  (error instanceof Error ? error.message : fallback).slice(0, 1_000);

async function approveReturn(
  admin: AdminGraphql,
  returnId: string,
  orderId: string,
) {
  const { returnApproveRequest } = await adminData<{
    returnApproveRequest: {
      return: { id: string; status: string; order: { id: string } } | null;
      userErrors: UserError[];
    };
  }>(
    admin,
    APPROVE_RETURN_MUTATION,
    buildReturnApprovalVariables(returnId),
    "Shopify could not approve the return.",
  );
  throwOnUserErrors(
    returnApproveRequest.userErrors,
    "Shopify could not approve the return",
  );
  const approved = returnApproveRequest.return;
  if (
    approved?.id !== returnId ||
    approved.order.id !== orderId ||
    approved.status !== "OPEN"
  )
    throw new Error(
      "Shopify did not confirm that this order's return is open. No refund was submitted.",
    );
}

// Maps the confirmed items onto the approved return. With `dispose`, each
// item is also disposed: restocked at the resolved location, or recorded as
// not restocked when no single location resolves.
async function returnLineItemsFor({
  admin,
  shop,
  returnId,
  items,
  dispose,
  // Items can come back without going into sellable stock: damaged, opened,
  // or waiting on inspection. Shopify records those as NOT_RESTOCKED, which is
  // what a disposition with no location resolves to.
  restock = true,
}: {
  admin: AdminGraphql;
  shop: string;
  returnId: string;
  items: RequestedItem[];
  dispose: boolean;
  restock?: boolean;
}) {
  const noDetails =
    "Shopify did not return the approved return's line items. No refund was submitted.";
  const details = (
    await adminData<{
      return: {
        order: { fulfillments: Array<{ location: { id: string } | null }> };
        returnLineItems: { nodes: Array<Partial<ReturnLineItemNode>> };
        reverseFulfillmentOrders: {
          nodes: Array<{ lineItems: { nodes: ReverseFulfillmentLineItemNode[] } }>;
        };
      } | null;
    }>(admin, RETURN_DETAILS_QUERY, { returnId }, noDetails)
  ).return;
  if (!details) throw new Error(noDetails);
  return buildReturnProcessLineItems({
    items,
    returnLineItems: details.returnLineItems.nodes.filter(
      (node): node is ReturnLineItemNode => typeof node.id === "string",
    ),
    reverseFulfillmentLineItems: details.reverseFulfillmentOrders.nodes.flatMap(
      (node) => node.lineItems.nodes,
    ),
    locationId: dispose && restock
      ? await resolveRestockLocation(
          shop,
          details.order.fulfillments.map((fulfillment) => fulfillment.location?.id),
        )
      : null,
    unlocatedDisposition: dispose ? "NOT_RESTOCKED" : undefined,
  });
}

// Everything after Shopify has an OPEN return: the fee-aware refund
// allocation, one returnProcess call, then the refund record. Items are
// disposed in the same call only when they are already back with the store.
export async function processApprovedReturn({
  admin,
  shop,
  recordId,
  orderId,
  returnId,
  items,
  confirmed,
  dispose,
  restock = true,
}: {
  admin: AdminGraphql;
  shop: string;
  recordId: string;
  orderId: string;
  returnId: string;
  items: RequestedItem[];
  confirmed: Money;
  dispose: boolean;
  restock?: boolean;
}) {
  // The only place money moves; rechecked here for every path that reaches it.
  await assertNotFunded({ shop, orderId, items, returnId });
  const returnProcessLineItems = await returnLineItemsFor({
    admin,
    shop,
    returnId,
    items,
    dispose,
    restock,
  });

  const noRefund =
    "Shopify could not calculate a refund to the original payment method for this return. No refund was issued.";
  const suggested = (
    await adminData<{
      return: {
        exchangeLineItems?: { nodes: Array<{ id: string }> };
        suggestedFinancialOutcome: {
          financialTransfer: {
            amount?: { presentmentMoney: Money };
            suggestedTransactions?: SuggestedRefundTransaction[];
          } | null;
        };
      } | null;
    }>(
      admin,
      SUGGESTED_OUTCOME_QUERY,
      {
        returnId,
        returnLineItems: returnProcessLineItems.map(({ id, quantity }) => ({
          id,
          quantity,
        })),
      },
      noRefund,
    )
  ).return;
  // The suggestion leaves exchanges out, so paying it would refund the customer
  // in full while the store still owes them the replacement.
  if (suggested?.exchangeLineItems?.nodes.length)
    throw new Error(
      "This return has an exchange in Shopify, so Gooper.io sent no refund. Finish it in Shopify, then choose Resolved in Shopify. Or remove the exchange there and use Retry.",
    );
  const transfer = suggested?.suggestedFinancialOutcome?.financialTransfer;
  if (!transfer?.amount || !transfer.suggestedTransactions)
    throw new Error(noRefund);
  if (
    !moneyAmountsMatch(transfer.amount.presentmentMoney.amount, confirmed.amount) ||
    transfer.amount.presentmentMoney.currencyCode !== confirmed.currencyCode
  )
    throw new Error(
      "The refund amount changed after confirmation. The return is open, but no refund was issued.",
    );
  const orderTransactions = buildReturnProcessTransactions(
    transfer.suggestedTransactions,
    confirmed,
  );

  // Commit the attempt before the irreversible API call. A timeout, crash,
  // or delayed listing must never be treated as permission to pay again.
  const intent = await prisma.agentReturn.updateMany({
    where: {
      id: recordId, shop, orderId, returnId, refundId: null, refundAttemptedAt: null,
      status: { in: ["RETURN_OPEN", "RETRYING", "RECEIVING"] },
      returnStatus: "OPEN",
    },
    data: { refundAttemptedAt: new Date() },
  });
  if (intent.count !== 1)
    throw new Error("The return changed or payment may already have started. Check Shopify before proceeding.");

  const { returnProcess } = await adminData<{
    returnProcess: {
      return: { id: string; status: string } | null;
      userErrors: UserError[];
    };
  }>(
    admin,
    RETURN_PROCESS_MUTATION,
    {
      input: {
        returnId,
        note: "Customer-confirmed automatic return",
        notifyCustomer: true,
        returnLineItems: returnProcessLineItems,
        financialTransfer: { issueRefund: { orderTransactions } },
      },
    },
    "Shopify could not process the return.",
  ).catch(async error=>{
    if (!(error instanceof ShopifyThrottleError)) throw error;
    // Keep the in-progress status: idle() offers Retry after five minutes.
    const paused = new RefundPausedError();
    await prisma.agentReturn.updateMany({
      where: {
        id: recordId,
        shop,
        refundId: null,
        returnStatus: "OPEN",
        status: { in: ["RECEIVING", "RETRYING", "RETURN_OPEN"] },
      },
      data: { refundAttemptedAt: null, failureReason: paused.message },
    });
    throw paused;
  });
  if (!returnProcess.return && returnProcess.userErrors.length)
    await prisma.agentReturn.updateMany({
      where: { id: recordId, refundId: null, returnStatus: "OPEN" },
      data: { refundAttemptedAt: null },
    });
  throwOnUserErrors(returnProcess.userErrors, "Shopify could not process the return");
  // An immediate refund leaves the return open until the item is received
  // (decision 6 in docs/PROJECT_STATE.md). Shopify can also answer OPEN for a
  // fully restocked return and close it a moment later, so requiring CLOSED
  // would flag a refund that succeeded. Whether money moved is read from
  // Shopify's refund record below.
  if (returnProcess.return?.id !== returnId)
    throw new Error(
      "Shopify did not confirm that this return was processed. No refund was confirmed submitted.",
    );

  let refund;
  try {
    refund = (await orderRefunds(admin, orderId)).find(
      (candidate) => candidate.return?.id === returnId,
    );
  } catch {
    // The refund transferred; only locating its record failed.
  }
  if (!refund) {
    // A webhook may already have saved the refund. Then leave the row as it is.
    await prisma.agentReturn.updateMany({
      where: { id: recordId, refundId: null, status: { in: ["RECEIVING", "RETRYING", "RETURN_OPEN"] } },
      data: {
        status: "NEEDS_ATTENTION",
        returnStatus: "PROCESSED",
        failureReason:
          "The return was processed, but its refund record could not be located to confirm payment status.",
      },
    });
    return prisma.agentReturn.findUniqueOrThrow({ where: { id: recordId } });
  }
  return recordRefund(recordId, refund, confirmed);
}

// Shopify is rechecked before any money moves. Returns the recorded row when
// a refund is already linked to the return; throws when the order was
// refunded outside the return since the request, or the return is not open;
// returns null when refunding now is safe.
async function settledOrBlocked(
  admin: AdminGraphql,
  record: AgentReturn & { returnId: string },
  approveRequested: boolean,
) {
  const refunds = await orderRefunds(admin, record.orderId);
  const linked = refunds.filter((refund) => refund.return?.id === record.returnId);
  if (linked.length === 1) return recordRefund(record.id, linked[0], record);
  const guessed = !!record.refundAttemptedAt && record.refundAttemptedAt.getTime() < MARKS_FROM_PAYMENTS &&
    // Allow for clock differences: an old payment must never look like an earlier refund.
    refunds.every(refund =>
      Date.parse(refund.createdAt) < record.createdAt.getTime() - REFUND_CLOCK_SKEW_MS
    );
  if (linked.length || refunds.length >= 250 || (record.refundAttemptedAt && !guessed) || ["PROCESSED", "CANCELLED", "DECLINED"].includes(record.returnStatus ?? ""))
    throw new Error("A payment may already have been sent. Check the payments in Shopify. Gooper.io will not send another refund.");
  for (const refund of refunds) {
    // Shopify timestamps can be rounded to a whole second.
    if (Date.parse(refund.createdAt) < record.createdAt.getTime() - 1000) continue;
    if (await conflictsWithReceipt(admin, refund.id, storedItems(record.requestedLineItems)) === false)
      continue;
    throw new Error(
      "This order was refunded in Shopify after the customer's request. Gooper.io issued no further refund. Resolve the return in Shopify.",
    );
  }
  const current = (
    await adminData<{
      return: { status: string; order: { id: string } } | null;
    }>(admin, RETURN_STATUS_QUERY, { returnId: record.returnId }, "Shopify could not read this return.")
  ).return;
  if (!current || current.order.id !== record.orderId)
    throw new Error(
      "Shopify no longer shows this return on the original order. No refund was issued.",
    );
  if (current.status === "REQUESTED" && approveRequested)
    await approveReturn(admin, record.returnId, record.orderId);
  else if (current.status !== "OPEN")
    throw new Error(
      `Shopify shows this return as ${current.status.toLowerCase()}. Gooper.io issued no further refund; check the order in Shopify.`,
    );
  if (guessed)
    await prisma.agentReturn.updateMany({
      where: {
        id: record.id,
        refundId: null,
        refundAttemptedAt: record.refundAttemptedAt,
      },
      data: { refundAttemptedAt: null },
    });
  return null;
}

const IDLE_MS = 5 * 60_000;
const REFUND_CLOCK_SKEW_MS = 5 * 60_000;
const RECEIPT_READ_FAILED =
  "Could not read the returned items. Try marking them received again.";
// Before this release, timestamps were backfilled from row updates.
const MARKS_FROM_PAYMENTS = Date.parse("2026-12-26T18:22:24Z");
export function idle(record: { status: string; updatedAt?: Date; shop?: string }) {
  return ["IN_PROGRESS", "RETURN_REQUESTED", "RETURN_OPEN", "RETRYING", "RECEIVING"].includes(record.status) &&
    !!record.updatedAt && record.updatedAt.getTime() <= Date.now() - IDLE_MS;
}

export function canRetryReturn(record: {
  status: string;
  returnId: string | null;
  refundId: string | null;
  amount: string | null;
  currencyCode: string | null;
  updatedAt?: Date;
  shop?: string;
}) {
  return (
    (record.status === "NEEDS_ATTENTION" || idle(record)) &&
    Boolean((record.returnId || (record.updatedAt)) &&
      !record.refundId && record.amount && record.currencyCode)
  );
}

export function canReceiveReturn(record: {
  status: string;
  returnId: string | null;
  refundTiming: string | null;
  itemReceivedAt: Date | null;
}) {
  // Returns submitted before refund timing existed were restocked at refund.
  if (!record.returnId || record.itemReceivedAt || !record.refundTiming)
    return false;
  return record.refundTiming === "ON_RECEIPT"
    ? record.status === "AWAITING_ITEM"
    : ["REFUND_SUBMITTED", "REFUND_RECORDED"].includes(record.status);
}

// A request Shopify never created a return for: turned down (NOT_SUBMITTED),
// or stopped before Shopify answered. Removing it changes nothing in Shopify.
export function canRemoveReturn(record: {
  status: string;
  returnId: string | null;
  refundId: string | null;
  returnStatus?: string|null;
  refundAttemptedAt?: Date|null;
}) {
  return (
    ["NOT_SUBMITTED", "NEEDS_ATTENTION"].includes(record.status) &&
    !record.refundAttemptedAt && (!record.returnId || record.returnStatus==="DECLINED") &&
    !record.refundId
  );
}

// A return with nothing left to do. Archiving clears it off the dashboard
// without deleting it: the record is the store's account of a refund, and a
// customer data request still reports it. Anything still asking for a decision
// stays on the list.
export function canArchiveReturn(record: {
  status: string;
  returnId: string | null;
  refundId: string | null;
  amount: string | null;
  currencyCode: string | null;
  refundTiming: string | null;
  itemReceivedAt: Date | null;
  archivedAt: Date | null;
  refundStatus?: string | null;
}) {
  return !record.archivedAt && (record.status === "RESOLVED" ||
    (["REFUND_SUBMITTED", "REFUND_RECORDED"].includes(record.status) &&
      !!record.refundId && record.refundStatus === "SUCCESS" && !canReceiveReturn(record)));
}

export function canResolveReturn(record: {
  status: string;
  updatedAt?: Date;
  refundStatus?: string | null;
  failureReason?: string | null;
  itemReceivedAt?: Date | null;
}) {
  return (
    (["AWAITING_ITEM", "REFUND_SUBMITTED", "REFUND_RECORDED"].includes(
      record.status,
    ) &&
      !!record.failureReason &&
      !record.itemReceivedAt) ||
    (record.status !== "RESOLVED" &&
      ["PENDING", "UNKNOWN"].includes(record.refundStatus ?? "")) ||
    (["REFUND_SUBMITTED", "REFUND_RECORDED"].includes(record.status) &&
      record.failureReason === RECEIPT_READ_FAILED) ||
    record.status === "NEEDS_ATTENTION" ||
    idle(record)
  );
}

export async function resolveInShopify(shop: string, id: string) {
  const record = await prisma.agentReturn.findFirst({ where: { shop, id } });
  if (!record || !canResolveReturn(record))
    throw new Error("This return cannot be resolved manually right now.");
  // The merchant explicitly attests that Shopify has been reconciled. Keep
  // the audit trail, without asserting a refund amount or processing stock.
  await prisma.agentReturn.update({
    where: { id, shop, status: record.status, updatedAt: record.updatedAt },
    data: { status: "RESOLVED", resolvedFrom: record.status },
  });
}

export async function reopenReturn(shop: string, id: string) {
  const record = await prisma.agentReturn.findFirst({ where: { shop, id, status: "RESOLVED" } });
  if (!record || isWixStore(shop)) throw new Error("This return is no longer resolved.");
  const previous = record.resolvedFrom;
  const status =
    !["FAILED", "MISMATCH"].includes(record.refundStatus ?? "") &&
    previous &&
    ["REFUND_SUBMITTED", "REFUND_RECORDED", "AWAITING_ITEM"].includes(previous)
      ? previous
      : "NEEDS_ATTENTION";
  await prisma.agentReturn.update({
    where: { id, shop, status: "RESOLVED", updatedAt: record.updatedAt },
    data: { status, resolvedFrom: null, archivedAt: null },
  });
}

export async function setReturnArchived(
  shop: string,
  agentReturnId: string,
  archived: boolean,
) {
  const record = await prisma.agentReturn.findFirst({
    where: { id: agentReturnId, shop },
  });
  if (!record) throw new Error("That return is no longer on this store.");
  if (archived && record.archivedAt) return;
  // Unarchiving is always allowed; archiving is not, while the return still
  // needs something from the merchant.
  if (archived && !canArchiveReturn(record))
    throw new Error(
      "This return still needs an action, so it stays on the list.",
    );
  await prisma.agentReturn.update({
    where: { id: record.id, shop, updatedAt: record.updatedAt },
    data: { archivedAt: archived ? new Date() : null },
  });
}

export async function removeUnsubmittedReturn(shop: string, agentReturnId: string, admin?: AdminGraphql) {
  const record = await prisma.agentReturn.findFirst({ where: { shop, id: agentReturnId } });
  const blocked = new Error("Only a request Shopify never created a return for can be removed.");
  if (!record || !canRemoveReturn(record)) throw blocked;
  if (record.status !== "NOT_SUBMITTED" && !isWixStore(shop)) {
    const client = admin ?? await adminFor(shop);
    if(record.returnId){
      const current=await adminData<{return:{status:string;order:{id:string}}|null}>(client,
        RETURN_STATUS_QUERY,{returnId:record.returnId},"Check the order in Shopify.");
      if(current.return?.status!=="DECLINED" || current.return.order.id!==record.orderId) throw blocked;
    } else if (await discoverReturn(client, record, storedItems(record.requestedLineItems)))
      throw new Error("Shopify already has a matching return. Use Retry to recover it.");
    const refunds = await orderRefunds(client, record.orderId);
    if (refunds.length >= 250) throw blocked;
    for(const refund of refunds){
      if (record.returnId && refund.return?.id===record.returnId) throw blocked;
      if(Date.parse(refund.createdAt) < record.createdAt.getTime()-1000) continue;
      if(await conflictsWithReceipt(client,refund.id,storedItems(record.requestedLineItems))!==false) throw blocked;
    }
  }
  const removed = await prisma.agentReturn.deleteMany({
    where: {
      id: agentReturnId, shop, updatedAt: record.updatedAt, status: record.status,
      returnId: record.returnId, refundId: null, refundAttemptedAt: null,
    },
  });
  if (removed.count !== 1) throw blocked;
}

function storedItems(value: Prisma.JsonValue): RequestedItem[] {
  const invalid = new Error("This return's stored items are unreadable. Resolve it in Shopify.");
  if (!Array.isArray(value) || !value.length) throw invalid;
  return value.map((entry) => {
    const item = entry as Record<string, unknown> | null;
    if (
      !item ||
      typeof item.lineItemId !== "string" ||
      !Number.isInteger(item.quantity) ||
      (item.quantity as number) < 1
    )
      throw invalid;
    return { lineItemId: item.lineItemId, quantity: item.quantity as number };
  });
}

// Merchant-initiated recovery for a return Shopify requested or approved but
// Gooper.io never refunded. Nothing is refunded twice (see settledOrBlocked), the
// amount must still equal what the customer confirmed, and an on-receipt
// return goes back to waiting for its item rather than refunding early.
export async function retryApprovedReturn(
  shop: string,
  agentReturnId: string,
  admin?: AdminGraphql,
) {
  const record = await prisma.agentReturn.findFirst({
    where: { id: agentReturnId, shop },
  });
  if (!record || !canRetryReturn(record))
    throw new Error(
      "Only a return that needs attention and has no recorded refund can be retried.",
    );
  const items = storedItems(record.requestedLineItems);
  const claimed = await prisma.agentReturn.updateMany({
    where: { id: record.id, shop, status: record.status, updatedAt: record.updatedAt, refundId: null },
    data: { status: "RETRYING", ...(isWixStore(shop) && !record.returnId
      ? {returnId:wixReturnId(record.id),returnStatus:"OPEN"} : {}) },
  });
  if (claimed.count !== 1)
    throw new Error("This return is already being retried.");
  try {
    if (isWixStore(shop))
      return await retryWixReturn(
        { ...record, amount: record.amount!, currencyCode: record.currencyCode! },
        items,
      );
    const client = admin ?? (await adminFor(shop));
    const returnId = record.returnId ?? await discoverReturn(client, record, items);
    if (!returnId) throw new Error("No matching return is visible in Shopify. Check the order before removing this request.");
    if (!record.returnId) {
      await withReturnOrderLock(shop, record.orderId, async (tx) => {
        const taken = await tx.agentReturn.findFirst({ where: { shop, returnId } });
        if (taken) throw new Error("This Shopify return already belongs to another request.");
        await tx.agentReturn.update({
          where: { id: record.id, status: "RETRYING", returnId: null },
          data: { returnId },
        });
      });
    }
    const settled = await settledOrBlocked(client, { ...record, returnId }, true);
    if (settled) return settled;
    const waiting =
      record.refundTiming === "ON_RECEIPT" && !record.itemReceivedAt;
    // A webhook may have reported a payment since the row was read. Keep it.
    const reopened = await prisma.agentReturn.updateMany({
      where: {
        id: record.id,
        status: "RETRYING",
        refundId: null,
        OR: [
          { returnStatus: null },
          // Shopify was just asked and says it is open. A stored CLOSED is then
          // older than a reopening, unless it arrived during this retry.
          {
            returnStatus: {
              in: ["REQUESTED", "OPEN", ...(record.returnStatus === "CLOSED" ? ["CLOSED"] : [])],
            },
          },
        ],
      },
      data: {
        returnStatus: "OPEN",
        ...(waiting ? { status: "AWAITING_ITEM", failureReason: null } : {}),
      },
    });
    if (reopened.count !== 1)
      throw new Error(
        "The return changed during the retry. Gooper.io sent no further refund. Check the payments in Shopify.",
      );
    if (waiting)
      return await prisma.agentReturn.findUniqueOrThrow({
        where: { id: record.id },
      });
    return await processApprovedReturn({
      admin: client,
      shop,
      recordId: record.id,
      orderId: record.orderId,
      returnId,
      items,
      confirmed: { amount: record.amount!, currencyCode: record.currencyCode! },
      // Returns from before refund timing existed restocked at refund time.
      dispose: record.refundTiming !== "IMMEDIATE",
      restock: record.restockRequested ?? !record.refundTiming,
    });
  } catch (error) {
    if (error instanceof RefundPausedError) throw error;
    await prisma.agentReturn.updateMany({
      where: { id: record.id, status: "RETRYING", refundId: null },
      data: {
        status: "NEEDS_ATTENTION",
        failureReason: errorText(error, "The retry failed."),
      },
    });
    throw error;
  }
}

// The merchant confirms the item is back. An immediately refunded return is
// restocked; an on-receipt return is refunded and restocked in one
// returnProcess call, after the same Shopify rechecks as a retry.
// What the dashboard's two buttons mean. Anything that does not say "false"
// restocks, so a form that omits the field behaves like the single button this
// replaced.
export const wantsRestock = (value: FormDataEntryValue | null | undefined) =>
  value !== "false";

export async function receiveReturnedItems(
  shop: string,
  agentReturnId: string,
  admin?: AdminGraphql,
  restock = true,
) {
  const record = await prisma.agentReturn.findFirst({
    where: { id: agentReturnId, shop },
  });
  if (!record || !canReceiveReturn(record))
    throw new Error(
      "Only an approved return that hasn't been marked received can be marked received.",
    );
  const items = storedItems(record.requestedLineItems);
  const onReceipt = record.refundTiming === "ON_RECEIPT";
  // RECEIVING also keeps a returns/process webhook for this very call from
  // flagging the return as processed outside Gooper.io.
  const claimed = await prisma.agentReturn.updateMany({
    where: { id: record.id, shop, status: record.status, itemReceivedAt: null },
    data: {
      itemReceivedAt: new Date(), restockRequested: restock,
      ...(onReceipt ? { status: "RECEIVING" } : {
        failureReason: "Receipt started. If it does not finish, verify inventory in the store before adjusting stock.",
      }),
    },
  });
  if (claimed.count !== 1)
    throw new Error("This return is already being marked received.");
  const returnId = record.returnId!;
  let inventoryReadOnly = !onReceipt && !isWixStore(shop);
  try {
    if (isWixStore(shop))
      return await receiveWixReturn(
        { ...record, restockRequested: restock, amount: record.amount!, currencyCode: record.currencyCode! },
        items,
        restock,
      );
    const client = admin ?? (await adminFor(shop));
    if (!onReceipt) {
      const dispositionInputs = (
        await returnLineItemsFor({
          admin: client,
          shop,
          returnId,
          items,
          dispose: true,
          restock,
        })
      ).flatMap((line) => line.dispositions);
      if (dispositionInputs.length) {
        inventoryReadOnly = false;
        const { reverseFulfillmentOrderDispose } = await adminData<{
          reverseFulfillmentOrderDispose: { userErrors: UserError[] };
        }>(
          client,
          DISPOSE_MUTATION,
          { dispositionInputs },
          "Shopify could not record the returned items.",
        );
        throwOnUserErrors(
          reverseFulfillmentOrderDispose.userErrors,
          "Shopify could not record the returned items",
        );
      }
      return await prisma.agentReturn.update({
        where: { id: record.id },
        data: { failureReason: null },
      });
    }
    const settled = await settledOrBlocked(client, { ...record, returnId }, false);
    if (settled) return settled;
    return await processApprovedReturn({
      admin: client,
      shop,
      recordId: record.id,
      orderId: record.orderId,
      returnId,
      items,
      confirmed: { amount: record.amount!, currencyCode: record.currencyCode! },
      dispose: true,
      restock,
    });
  } catch (error) {
    if (error instanceof RefundPausedError) throw error;
    // Never re-arm a payment or inventory button on a lost write response.
    // An inventory problem does not undo a payment or suppress its webhooks.
    const refused = error instanceof ReturnNotCreatedError;
    await prisma.agentReturn.updateMany({
      where: {
        id: record.id, shop,
        ...(onReceipt ? { status: "RECEIVING", refundId: null }
          : { status: { in: ["REFUND_SUBMITTED", "REFUND_RECORDED"] } }),
      },
      data: {
        ...(onReceipt ? { status: refused ? "AWAITING_ITEM" : "NEEDS_ATTENTION" } : {}),
        ...(refused || inventoryReadOnly ? { itemReceivedAt: null, restockRequested: null } : {}),
        failureReason: onReceipt ? errorText(error, "Check the refund and stock in the store.")
          : inventoryReadOnly ? RECEIPT_READ_FAILED
          : "Inventory update unconfirmed. Check the returned items in the store before adjusting stock.",
      },
    });
    throw error;
  }
}

// A string is a live Shopify customer session, which applies the store's own
// return rules. Otherwise it's a store link's verified customer, reached
// through the Admin API with the return rules the merchant confirmed in Gooper.io.
function includeVariant(line: {
  presentmentTitle: string;
  variantTitle?: string | null;
}) {
  const variant = line.variantTitle?.trim();
  if (
    variant &&
    variant !== "Default Title" &&
    !line.presentmentTitle.endsWith(" - " + variant)
  )
    line.presentmentTitle += " - " + variant;
}

export async function getReturnableOrders(
  shop: string,
  access: CustomerAccess,
): Promise<{ customerId: string; orders: ReturnableOrder[] }> {
  if (isWixStore(shop)) {
    // Wix customers are always reached by their confirmed order email.
    if (typeof access === "string" || !("email" in access))
      throw new ShopperError(
        "This store link can't reach Wix orders. Link the store again by email.",
      );
    return wixCustomerOrders(shop, access, await wixApiFor(shop));
  }
  if (typeof access !== "string") return verifiedCustomerOrders(shop, access);
  const orders: ReturnableOrder[] = [];
  let customerId: string | undefined;
  let after: string | null = null;
  const seen = new Set<string>();
  for (;;) {
    const { customer }: CustomerOrdersResponse = await customerAccountGraphql<CustomerOrdersResponse>(
      shop, access, CUSTOMER_ORDERS_QUERY, { first: 20, after },
    );
    if (customerId && customerId !== customer.id)
      throw new ShopperError("Customer session changed. Sign in again.");
    customerId = customer.id;
    for (const order of customer.orders.nodes) {
      for (const line of order.lineItems?.nodes ?? []) includeVariant(line);
      for (const entry of order.returnInformation?.returnableLineItems.nodes ??
        [])
        includeVariant(entry.lineItem);
    }
    orders.push(...customer.orders.nodes);
    if (!customer.orders.pageInfo?.hasNextPage) return { customerId, orders };
    after = customer.orders.pageInfo.endCursor;
    if (!after || seen.has(after) || seen.size >= 49)
      throw new ShopperError(
        "Shopify could not load the complete purchase history. Contact the store before proceeding.",
      );
    seen.add(after);
  }
}

export async function calculateReturn(
  shop: string,
  access: CustomerAccess,
  order: ReturnableOrder,
  items: RequestedItem[],
): Promise<ReturnCalculation> {
  if (isWixStore(shop))
    return calculateWixReturn(shop, order, items, await wixApiFor(shop));
  if (typeof access !== "string")
    return calculateVerifiedReturn(shop, order, items);
  const result = await customerAccountGraphql<ReturnCalculationResponse>(
    shop,
    access,
    CALCULATE_RETURN_QUERY,
    { orderId: order.id, returnLineItems: items },
  );

  return result.returnCalculate;
}

async function requestCustomerReturn(
  shop: string,
  customerToken: string,
  orderId: string,
  items: RequestedItem[],
  customerNote: string | undefined,
  returnReasonDefinitionId: string,
) {
  const requestResult = await customerAccountGraphql<{
    orderRequestReturn: {
      return: { id: string; status: string } | null;
      userErrors: UserError[];
    };
  }>(shop, customerToken, REQUEST_RETURN_MUTATION, {
    orderId,
    requestedLineItems: items.map((item) => ({
      ...item,
      returnReasonDefinitionId,
      customerNote: customerNote?.slice(0, 300),
    })),
  }).catch((error: unknown) => {
    // Shopify refused without running the request, for example for a missing
    // permission or an ended session, so no return exists.
    if (error instanceof CustomerAccountApiError && error.rejected)
      throw new ReturnNotCreatedError(error.message, { cause: error });
    throw error;
  });
  const { userErrors } = requestResult.orderRequestReturn;
  if (userErrors.length)
    throw new ReturnNotCreatedError(
      `Shopify could not request the return: ${userErrors.map((error) => error.message).join("; ")}`,
    );
  const returnId = requestResult.orderRequestReturn.return?.id;
  if (!returnId) throw new ReturnNotCreatedError("Shopify did not create a return.");
  return returnId;
}

// A refusal can still hide a return that Shopify opened. False when the check
// itself fails, so a busy Shopify never locks the customer out.
async function returnExists(shop: string, record: AgentReturn, items: RequestedItem[]) {
  try {
    const returnId = await discoverReturn(await adminFor(shop), record, items);
    return !!returnId && !(await prisma.agentReturn.findFirst({ where: { shop, returnId } }));
  } catch {
    return false;
  }
}

export async function executeAutomaticReturn({
  shop,
  customerToken,
  orderId,
  items,
  customerNote,
  idempotencyKey,
  expectedRefund,
  refundTiming,
  quotedAt = new Date(),
  postageRevision,
  checkPayment = assertOriginalPayment,
  lookupReturnReason = (store) => otherReturnReasonId(store),
}: {
  shop: string;
  customerToken: CustomerAccess;
  orderId: string;
  items: RequestedItem[];
  customerNote?: string;
  idempotencyKey: string;
  expectedRefund: Money;
  refundTiming: RefundTiming;
  quotedAt?: Date;
  postageRevision?: string;
  checkPayment?: typeof assertOriginalPayment;
  lookupReturnReason?: (shop: string) => Promise<string>;
}) {
  const policy = await effectivePolicy(shop,await prisma.storePolicy.findUnique({ where: { shop } }));
  if (!policy?.automaticRefundsEnabled) {
    throw new ShopperError(
      "Automatic refunds are not enabled for this store. No return or refund was created.",
    );
  }

  const { customerId, orders } = await getReturnableOrders(shop, customerToken);
  // Earlier identity hashes still match a retry recorded before a secret rotation.
  const subjectHashes = customerIdentityHashes(customerId);
  const subjectHash = subjectHashes[0];
  const key = { shop_idempotencyKey: { shop, idempotencyKey } };
  function verifyExisting(existing: AgentReturn | null) {
    if (existing && (!subjectHashes.includes(existing.customerSubjectHash) ||
      existing.orderId !== orderId || !sameReturnItems(existing.requestedLineItems, items)))
      throw new Error("This idempotency key belongs to a different customer return request.");
    if (existing?.status === "NOT_SUBMITTED")
      throw new ShopperError(
        "That confirmation was declined. Nothing was submitted. Get a new quote and wait for a new yes before submitting it.",
      );
    return existing;
  }
  const existing = verifyExisting(await prisma.agentReturn.findUnique({ where: key }));
  if (existing) return existing;

  const reserve = async () => {
    // The customer agreed to when the refund would arrive; a store that changed
    // its timing since the quote needs a fresh confirmation.
    if (refundTimingOf(policy.refundTiming) !== refundTiming)
      throw new ShopperError(
        "The store changed when refunds are issued after this quote. Nothing was submitted. Request a new quote and confirm it again.",
      );

    const order = orders.find((candidate) => candidate.id === orderId);
    if (!order) {
      throw new ShopperError(
        "That order is not available in the authenticated customer's account.",
      );
    }

    const ageInDays =
      (Date.now() - new Date(order.processedAt).getTime()) / 86_400_000;
    if (!Number.isFinite(ageInDays) || ageInDays > policy.returnWindowDays) {
      throw new ShopperError(
        `This order is outside the store's ${policy.returnWindowDays}-day return window.`,
      );
    }

    const returnable = new Map(
      order.returnInformation.returnableLineItems.nodes.map((entry) => [
        entry.lineItem.id,
        entry.quantity,
      ]),
    );
    if (!items.length || items.length > 50 || hasDuplicateLineItems(items)) {
      throw new ShopperError(
        "Each line item can appear only once in a return request.",
      );
    }
    for (const item of items) {
      const available = returnable.get(item.lineItemId) ?? 0;
      if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > available) {
        throw new ShopperError(
          "One or more requested quantities are not currently returnable.",
        );
      }
    }
    // Units Gooper already paid the customer for must not also be refunded to
    // the original payment method. Checked before Shopify is asked for a return.
    await assertNotFunded({ shop, orderId, items, returnable });

    const calculation = await calculateReturn(
      shop,
      customerToken,
      order,
      items,
    );
    const quote = refundFromReturnTotal(calculation.financialSummary.returnTotalSet.presentmentMoney);
    assertConfirmedAmount(quote, expectedRefund);
    const policyAmount = refundFromReturnTotal(calculation.financialSummary.returnTotalSet.shopMoney);
    if (policyAmount.currencyCode !== policy.currencyCode) {
      throw new ShopperError(
        `The store's automatic-refund policy currency (${policy.currencyCode}) does not match its Shopify currency (${policyAmount.currencyCode}). Nothing was submitted.`,
      );
    }
    if (moneyIsAbove(policyAmount.amount, policy.maxAutoRefundAmount)) {
      throw new ShopperError(
        `The ${quote.amount} ${quote.currencyCode} refund exceeds this store's automatic refund limit.`,
      );
    }

    await checkPayment(shop, orderId, quote, undefined, items);
    return withReturnOrderLock(shop, orderId, async (tx) => {
      const previous = await tx.agentReturn.findUnique({ where: key });
      const replay = verifyExisting(previous);
      if (replay) return { replay };
      await assertNoUnresolvedReturn(shop, orderId, items, previous?.id, quotedAt, tx);
      await assertNotFunded({ shop, orderId, items, returnable, client: tx });
      const data = {
        orderName: order.name,
        customerSubjectHash: subjectHash,
        amount: quote.amount,
        currencyCode: quote.currencyCode,
        ...(isWixStore(shop) ? {
          approvedRestocking:policy.restockingFeePercent, approvedShipping:policy.returnShippingFee,
        }:{}),
        refundTiming,
      };
      const record = await tx.agentReturn.create({
        data: { ...data, shop, orderId, idempotencyKey, requestedLineItems: items,
          ...(postageRevision && !isWixStore(shop)
            ? { postageJob: { create: { revision: postageRevision } } } : {}),
        },
      });
      return { record, quote, order };
    });
  };

  const reservation = await reserve().catch(async (error: unknown) => {
    // A concurrent submit can use the last returnable unit during preflight.
    const replay = verifyExisting(await prisma.agentReturn.findUnique({ where: key }));
    if (replay) return { replay };
    throw error;
  });
  if ("replay" in reservation && reservation.replay) return reservation.replay;
  if (!("record" in reservation) || !reservation.record) throw new Error("The return could not be reserved.");
  const { record, quote, order } = reservation;

  if (isWixStore(shop))
    return submitWixReturn({
      record: { ...record, refundTiming },
      items,
      confirmed: quote,
    });

  let returnId: string;
  try {
    returnId =
      typeof customerToken === "string"
        ? await requestCustomerReturn(
            shop,
            customerToken,
            orderId,
            items,
            customerNote,
            // Looked up before Shopify is asked, so a failure submits nothing.
            await lookupReturnReason(shop).catch((error: unknown) => {
              throw new ReturnNotCreatedError(
                errorText(error, "Shopify could not list return reasons."),
                { cause: error },
              );
            }),
          )
        : await requestVerifiedReturn(shop, order, items, customerNote);
  } catch (error) {
    // Only a clear refusal from Shopify is safe to try again. Anything else
    // may have created a return, so the merchant checks first.
    const refused =
      error instanceof ReturnNotCreatedError ||
      error instanceof ShopifyThrottleError
        ? !(await returnExists(shop, record as AgentReturn, items))
        : false;
    await prisma.agentReturn.update({
      where: { id: record.id, status: "IN_PROGRESS" },
      data: {
        status: refused ? "NOT_SUBMITTED" : "NEEDS_ATTENTION",
        failureReason: errorText(error, "Unknown automatic return error."),
      },
    });
    if (refused)
      throw refusedReturn(error);
    throw error;
  }

  try {
    await prisma.agentReturn.update({
      where: { id: record.id, status: "IN_PROGRESS" },
      data: {
        returnId,
        status: "RETURN_REQUESTED",
        returnStatus: "REQUESTED",
      },
    });

    const admin = await adminFor(shop);
    await approveReturn(admin, returnId, orderId);
    if (refundTiming === "ON_RECEIPT")
      return await prisma.agentReturn.update({
        where: { id: record.id, status: "RETURN_REQUESTED", refundId: null },
        data: { status: "AWAITING_ITEM", returnStatus: "OPEN" },
      });
    await prisma.agentReturn.update({
      where: { id: record.id, status: "RETURN_REQUESTED", refundId: null },
      data: { status: "RETURN_OPEN", returnStatus: "OPEN" },
    });

    // Refunded before the item ships back, so nothing is restocked yet; the
    // merchant restocks by marking the item received.
    return await processApprovedReturn({
      admin,
      shop,
      recordId: record.id,
      orderId,
      returnId,
      items,
      confirmed: quote,
      dispose: false,
    });
  } catch (error) {
    if (error instanceof RefundPausedError) throw error;
    await prisma.agentReturn.updateMany({
      where: { id: record.id, status: { in: ["IN_PROGRESS", "RETURN_REQUESTED", "RETURN_OPEN"] }, refundId: null },
      data: {
        status: "NEEDS_ATTENTION",
        failureReason: errorText(error, "Unknown automatic return error."),
      },
    });
    throw error;
  }
}

export function assertConfirmedAmount(actual: Money, expected: Money) {
  if (!expected || actual.currencyCode !== expected.currencyCode ||
      !moneyAmountsMatch(actual.amount, expected.amount) || Number(actual.amount) <= 0) {
    throw new ShopperError(
      "The refund amount changed or is invalid. Nothing was submitted. Request a new quote and confirm it again.",
    );
  }
}
