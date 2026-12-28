import { ShopperError } from "./shopper-error.server";
import { Prisma } from "@prisma/client";
import type { Money } from "./automatic-return.server";
import { adminData, adminFor, type AdminGraphql } from "./shopify-admin.server";
import { isWixStore } from "./store-platform.server";

const ORIGINAL_PAYMENT = `#graphql
  query OriginalPaymentEligibility($id: ID!) {
    order(id: $id) {
      totalOutstandingSet { presentmentMoney { amount currencyCode } }
      refundDiscrepancySet { presentmentMoney { amount currencyCode } }
      transactions(first: 100) {
        kind status gateway manualPaymentGateway
        amountSet { presentmentMoney { amount currencyCode } }
      }
    }
  }
`;

type Payment = {
  kind: string;
  status: string;
  gateway: string | null;
  manualPaymentGateway: boolean;
  amountSet: { presentmentMoney: Money };
};

// This is a conservative preflight. Shopify still chooses the original
// allocations on the approved return, which must pass the settlement checks.
export async function assertOriginalPayment(
  shop: string,
  orderId: string,
  expectedRefund: Money,
  admin?: AdminGraphql,
) {
  if (isWixStore(shop)) {
    const {checkWixPayment}=await import("./wix/wix-returns.server");
    const {wixApiFor}=await import("./wix/wix-client.server");
    return checkWixPayment(await wixApiFor(shop),orderId,expectedRefund);
  }
  const unavailable =
    "This order's original payment can't be verified for an automatic refund. Contact the store. Nothing was submitted.";
  const { order } = await adminData<{
    order: {
      totalOutstandingSet: { presentmentMoney: Money };
      refundDiscrepancySet: { presentmentMoney: Money };
      transactions: Payment[];
    } | null;
  }>(
    admin ?? (await adminFor(shop)),
    ORIGINAL_PAYMENT,
    { id: orderId },
    unavailable,
  );
  const payments = order?.transactions;
  if (!payments?.length || payments.length >= 100)
    throw new ShopperError(unavailable);
  let available = new Prisma.Decimal(0);
  for (const payment of payments) {
    const refund = payment.kind === "REFUND";
    if (
      refund
        ? ["FAILURE", "ERROR"].includes(payment.status)
        : !["SALE", "CAPTURE"].includes(payment.kind) ||
          payment.status !== "SUCCESS"
    )
      continue;
    const money = payment.amountSet.presentmentMoney;
    if (
      !money ||
      money.currencyCode !== expectedRefund.currencyCode ||
      !/^\d+(\.\d+)?$/.test(money.amount) ||
      (!refund &&
        (payment.manualPaymentGateway !== false ||
          !payment.gateway?.trim() ||
          payment.gateway.trim().toLowerCase() === "manual"))
    )
      throw new ShopperError(unavailable);
    available = refund
      ? available.minus(money.amount)
      : available.plus(money.amount);
  }
  if (available.lt(expectedRefund.amount)) throw new ShopperError(unavailable);
  const balance = (set?: { presentmentMoney: Money }) => {
    const money = set?.presentmentMoney;
    if (
      money?.currencyCode !== expectedRefund.currencyCode ||
      !/^-?\d+(\.\d+)?$/.test(money.amount)
    )
      throw new ShopperError(unavailable);
    return new Prisma.Decimal(money.amount);
  };
  const owed = balance(order?.totalOutstandingSet);
  // Shopify counts money refunded beyond the chosen items or shipping as a
  // negative discrepancy. It may also show up as owed, though it isn't a debt.
  const discrepancy = balance(order?.refundDiscrepancySet);
  const debt = discrepancy.lt(0) ? owed.plus(discrepancy) : owed;
  if (debt.gt(0))
    throw new ShopperError(
      "This order isn't fully paid, so the store has to work out its refund. Contact the store. Nothing was submitted.",
    );
  // A small goodwill refund is fine. One worth half this return or more may
  // already have paid for it.
  if (
    discrepancy.lt(0) &&
    discrepancy.plus(discrepancy).plus(expectedRefund.amount).lte(0)
  )
    throw new ShopperError(
      "The store already sent a refund on this order without saying which item it was for. Contact the store to finish this return. Nothing was submitted.",
    );
}
