import { type AgentReturn, Prisma } from "@prisma/client";
import prisma from "../db.server";
import { refundPaymentStatus } from "../refund-status";
import { adminData, type AdminGraphql } from "./shopify-admin.server";
import {
  moneyAmountsMatch,
  sameReturnItems,
  subtotalHoldsTax,
  type RequestedItem,
} from "./return-guards.server";

type Page = { pageInfo: { hasNextPage: boolean } };

type OrderRefund = {
  id: string;
  createdAt: string;
  return: { id: string } | null;
  totalRefundedSet: {
    presentmentMoney: { amount: string; currencyCode: string };
  };
  transactions: Page & { nodes: Array<{ kind: string; status: string }> };
};

type AmountSet = { presentmentMoney: { amount: string; currencyCode: string } };

function amountOf(set: AmountSet | undefined, currency: string | undefined) {
  const value = set?.presentmentMoney;
  return new Prisma.Decimal(
    currency &&
      value?.currencyCode === currency &&
      /^\d+(?:\.\d+)?$/.test(value.amount)
      ? value.amount
      : NaN,
  );
}

const ORDER_REFUNDS_QUERY = `#graphql
  query OrderRefundsForReturn($orderId: ID!) {
    order(id: $orderId) {
      refunds(first: 250) {
        id
        createdAt
        return { id }
        totalRefundedSet { presentmentMoney { amount currencyCode } }
        transactions(first: 100) {
          nodes { kind status }
          pageInfo { hasNextPage }
        }
      }
    }
  }
`;

const REFUND_ITEMS_QUERY = `#graphql
  query RefundItemsForReceipt($id: ID!) {
    node(id: $id) {
      ... on Refund {
        order { taxesIncluded }
        totalRefundedSet { presentmentMoney { amount currencyCode } }
        refundLineItems(first: 250) {
          nodes {
            quantity
            lineItem {
              id
              discountedUnitPriceAfterAllDiscountsSet {
                presentmentMoney { amount currencyCode }
              }
            }
            subtotalSet { presentmentMoney { amount currencyCode } }
            totalTaxSet { presentmentMoney { amount currencyCode } }
          }
          pageInfo { hasNextPage }
        }
      }
    }
  }
`;

const ORDER_RETURNS_QUERY = `#graphql
  query OrderReturnsForRecovery($orderId: ID!) {
    order(id: $orderId) {
      returns(first: 20, reverse: true) {
        pageInfo { hasNextPage }
        nodes {
          id
          createdAt
          returnLineItems(first: 50) {
            pageInfo { hasNextPage }
            nodes {
              ... on ReturnLineItem {
                quantity
                fulfillmentLineItem { lineItem { id } }
              }
            }
          }
        }
      }
    }
  }
`;

// Without read_all_orders, Shopify hides orders over 60 days old.
export class HiddenOrderError extends Error {
  constructor() {
    super(
      "Shopify no longer shows this order to Gooper.io, usually because it is over 60 days old. Gooper.io sent no refund now. Refund and restock the return in Shopify, then choose Resolved in Shopify.",
    );
  }
}

export async function orderRefunds(admin: AdminGraphql, orderId: string) {
  const { order } = await adminData<{
    order: { refunds: OrderRefund[] } | null;
  }>(
    admin,
    ORDER_REFUNDS_QUERY,
    { orderId },
    "Shopify could not list this order's refunds.",
  );
  if (!order) throw new HiddenOrderError();
  if (order.refunds.length >= 250)
    throw new Error(
      "The refund history may be incomplete. Verify the order in Shopify before proceeding.",
    );
  return order.refunds;
}

// On receipt an itemized refund confined to different lines does not block
// the return. An unallocated credit cannot safely be attributed to other items.
export async function conflictsWithReceipt(
  admin: AdminGraphql,
  id: string,
  items: RequestedItem[],
) {
  const { node } = await adminData<{
    node: {
      order?: { taxesIncluded: boolean };
      totalRefundedSet: AmountSet;
      refundLineItems: Page & {
        nodes: {
          quantity?: number;
          lineItem: {
            id: string;
            discountedUnitPriceAfterAllDiscountsSet?: AmountSet;
          } | null;
          subtotalSet: AmountSet;
          totalTaxSet: AmountSet;
        }[];
      };
    } | null;
  }>(
    admin,
    REFUND_ITEMS_QUERY,
    { id },
    "Shopify could not verify the refunded items.",
  );
  const lines = node?.refundLineItems;
  const currency = node?.totalRefundedSet?.presentmentMoney?.currencyCode;
  // Fail closed if neither interpretation of a tax-inclusive line fits.
  const taxOf = (line: NonNullable<typeof lines>["nodes"][number]) => {
    const tax = amountOf(line.totalTaxSet, currency);
    if (!node?.order?.taxesIncluded || tax.isZero()) return tax;
    const unit = amountOf(
      line.lineItem?.discountedUnitPriceAfterAllDiscountsSet, currency,
    );
    const inside = subtotalHoldsTax(
      line.subtotalSet.presentmentMoney.amount,
      line.totalTaxSet.presentmentMoney.amount,
      unit.toNumber() * (line.quantity ?? NaN),
    );
    if (inside === undefined) return new Prisma.Decimal(NaN);
    return inside ? new Prisma.Decimal(0) : tax;
  };
  return (
    !lines?.nodes.length ||
    lines.pageInfo.hasNextPage ||
    lines.nodes.some(
      ({ lineItem }) =>
        !lineItem || items.some((item) => item.lineItemId === lineItem.id),
    ) ||
    // Money beyond the listed items may cover this return. NaN also blocks.
    !amountOf(node?.totalRefundedSet, currency).lte(
      lines.nodes.reduce(
        (sum, line) =>
          sum
            .plus(amountOf(line.subtotalSet, currency))
            .plus(taxOf(line)),
        new Prisma.Decimal("0.01"), // rounding
      ),
    )
  );
}

// A webhook can win between the lookup and save. Conditional writes never
// replace a failure, cancellation, manual resolution or stronger evidence.
export async function recordRefund(
  recordId: string,
  refund: OrderRefund,
  expected: { amount: string | null; currencyCode: string | null; refundId?: string | null },
  client: Prisma.TransactionClient = prisma,
  eventStatus?: ReturnType<typeof refundPaymentStatus>,
) {
  const actual = refund.totalRefundedSet?.presentmentMoney;
  const matches =
    actual &&
    expected.amount &&
    actual.currencyCode === expected.currencyCode &&
    moneyAmountsMatch(actual.amount, expected.amount);
  const payment = refundPaymentStatus(
    refund.transactions.nodes,
    refund.transactions.pageInfo.hasNextPage,
  );
  const outcome =
    eventStatus === "FAILED" || payment === "FAILED"
      ? "FAILED"
      : !matches &&
          !(
            payment === "PENDING" &&
            expected.amount &&
            expected.currencyCode &&
            actual?.currencyCode === expected.currencyCode &&
            /^0+(?:\.0+)?$/.test(actual.amount)
          )
        ? "MISMATCH"
        : payment;
  const failureReason =
    outcome === "FAILED"
      ? "Shopify reported a failed refund transaction. Check all payments before retrying. Part of the refund may have succeeded."
      : outcome === "MISMATCH"
        ? "Shopify's refund amount or currency differs from the confirmed amount. Check the payments in Shopify."
        : null;
  const saved = await client.agentReturn.updateMany({
    where: {
      id: recordId,
      status: { not: "RESOLVED" },
      AND: [
        { OR: [{ refundId: null }, { refundId: refund.id }] },
        {
          OR: [
            { returnStatus: null },
            { returnStatus: { notIn: ["CANCELLED", "DECLINED"] } },
          ],
        },
        {
          OR: [
            { refundStatus: null },
            {
              refundStatus: {
                notIn: [
                  "FAILED",
                  "MISMATCH",
                  ...(!failureReason ? ["SUCCESS"] : []),
                  ...(outcome === "UNKNOWN" ? ["PENDING"] : []),
                ],
              },
            },
          ],
        },
      ],
    },
    data: {
      refundId: refund.id,
      returnStatus: "PROCESSED",
      status: failureReason
        ? "NEEDS_ATTENTION"
        : eventStatus
          ? "REFUND_RECORDED"
          : "REFUND_SUBMITTED",
      refundStatus: outcome,
      // A payment settling later says nothing about a stock problem.
      ...(failureReason || !expected.refundId ? { failureReason } : {}),
    },
  });
  if (!saved.count && eventStatus === "FAILED")
    await client.agentReturn.updateMany({
      where: { id: recordId, status: { not: "RESOLVED" }, refundId: null },
      data: {
        refundId: refund.id,
        refundStatus: "FAILED",
        status: "NEEDS_ATTENTION",
        failureReason,
      },
    });
  return client.agentReturn.findUniqueOrThrow({ where: { id: recordId } });
}

type Candidate = {
  id: string;
  createdAt: string;
  returnLineItems: Page & {
    nodes: {
      quantity?: number;
      fulfillmentLineItem?: { lineItem: { id: string } };
    }[];
  };
};

export async function discoverReturn(
  admin: AdminGraphql,
  record: AgentReturn,
  items: RequestedItem[],
) {
  const { order } = await adminData<{
    order: { returns: Page & { nodes: Candidate[] } } | null;
  }>(
    admin,
    ORDER_RETURNS_QUERY,
    { orderId: record.orderId },
    "Unable to check Shopify returns.",
  );
  const ambiguous = new Error(
    "Shopify may already have this return. Check the order and resolve it in Shopify.",
  );
  if (!order) throw new HiddenOrderError();
  if (order.returns.pageInfo.hasNextPage) throw ambiguous;
  const matches = [];
  for (const candidate of order.returns.nodes) {
    const created = Date.parse(candidate.createdAt);
    if (!Number.isFinite(created)) throw ambiguous;
    if (created < record.createdAt.getTime() - 1000) continue;
    if (candidate.returnLineItems.pageInfo.hasNextPage) throw ambiguous;
    const totals = new Map<string, number>();
    for (const node of candidate.returnLineItems.nodes) {
      const id = node.fulfillmentLineItem?.lineItem.id;
      if (!id || !node.quantity) throw ambiguous;
      totals.set(id, (totals.get(id) ?? 0) + node.quantity);
    }
    if (!items.some((item) => totals.has(item.lineItemId))) continue;
    if (
      !sameReturnItems(
        Array.from(totals, ([lineItemId, quantity]) => ({
          lineItemId,
          quantity,
        })),
        items,
      )
    )
      throw ambiguous;
    matches.push(candidate.id);
  }
  if (matches.length > 1) throw ambiguous;
  return matches[0] ?? null;
}
