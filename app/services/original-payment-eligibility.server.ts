import { ShopperError } from "./shopper-error.server";
import { Prisma } from "@prisma/client";
import type { Money } from "./automatic-return.server";
import { adminData, adminFor, type AdminGraphql } from "./shopify-admin.server";
import { isWixStore } from "./store-platform.server";

const ORIGINAL_PAYMENT = `#graphql
  query OriginalPaymentEligibility($id: ID!) {
    order(id: $id) {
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
    order: { transactions: Payment[] } | null;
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
}
