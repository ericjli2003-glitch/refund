import { ShopperError } from "./shopper-error.server";
import { effectivePolicy } from "./order-window.server";
import { merchantLabel } from "./merchant-label.server";
import type { AgentReturn } from "@prisma/client";
import { assertOriginalPayment } from "./original-payment-eligibility.server";
import {
  assertNoUnresolvedReturn,
  withReturnOrderLock,
} from "./return-order-guard.server";
import { randomUUID } from "node:crypto";
import * as z from "zod/v4";
import prisma from "../db.server";
import {
  fundedConflict,
  reservedFundedUnits,
} from "./funded-entitlements.server";
import { describeRefundProgress } from "../refund-status";
import {
  calculateReturn,
  assertConfirmedAmount,
  executeAutomaticReturn,
  getReturnableOrders,
  refundTimingOf,
  type ReturnableOrder,
} from "./automatic-return.server";
import { moneyIsAbove, refundFromReturnTotal } from "./return-guards.server";
import {
  noteReturnRulesDrift,
  type CustomerAccess,
} from "./verified-customer-returns.server";
import {
  customerIdentityHash,
  signQuote,
  verifyQuoteSignature,
} from "./customer-security.server";
import { resolveReturning, returningSchema } from "./return-wording.server";
import { returnInstructionsSentence } from "./return-guidance.server";
import { isWixStore } from "./store-platform.server";

// A basket holds items from a few of the customer's orders at one store.
// Shopify opens a return per order, so each order keeps its own quote, refund
// and record, and one order failing never hides another that succeeded.
const MAX_ORDERS = 5;
const MAX_BASKET_ITEMS = 50;
const QUOTE_LIFETIME_MS = 600_000;

const wixId = /^[A-Za-z0-9_-]{1,128}$/;
const shopifyLineId = /^gid:\/\/shopify\/LineItem\/\d+$/;
const shopifyOrderId = /^gid:\/\/shopify\/Order\/\d+$/;

export const returnItemsSchema = z
  .array(
    z.strictObject({
      lineItemId: z.string().regex(shopifyLineId).or(z.string().regex(wixId)),
      quantity: z.number().int().positive().max(1000),
    }),
  )
  .min(1)
  .max(MAX_BASKET_ITEMS)
  .refine(
    (items) =>
      new Set(items.map((item) => item.lineItemId)).size === items.length,
    "Each item must appear only once.",
  );

const orderIdSchema = z
  .string()
  .regex(shopifyOrderId)
  .or(z.string().regex(wixId));
const moneySchema = z.object({ amount: z.string(), currencyCode: z.string() });
const orderSelectionSchema = z.strictObject({
  orderId: orderIdSchema,
  items: returnItemsSchema,
});
const signedOrderSchema = orderSelectionSchema.extend({
  expectedRefund: moneySchema,
});

export const quoteInputSchema = z
  .strictObject({
    orderId: orderIdSchema.optional(),
    items: returnItemsSchema.optional(),
    orders: z.array(orderSelectionSchema).min(1).max(MAX_ORDERS).optional(),
    returning: returningSchema.optional(),
    checkOnly: z.boolean().optional(),
  })
  .refine((input) => {
    const single = Boolean(input.orderId && input.items);
    return (
      Boolean(input.orderId) === Boolean(input.items) &&
      [single, input.orders, input.returning].filter(Boolean).length === 1
    );
  }, "Choose what to return using exactly one of returning, orders, or orderId together with items.");

export const confirmInputSchema = z.strictObject({
  quoteId: z.string().uuid().optional(),
  quoteToken: z.string().min(1).max(32_000),
  customerConfirmed: z.literal(true),
  customerNote: z.string().max(300).optional(),
});

export type OrderSelection = z.infer<typeof orderSelectionSchema>;

function checkPlatformIds(orders: OrderSelection[], shop: string) {
  const orderPattern = isWixStore(shop) ? wixId : shopifyOrderId;
  const linePattern = isWixStore(shop) ? wixId : shopifyLineId;
  if (
    orders.some(
      (order) =>
        !orderPattern.test(order.orderId) ||
        order.items.some((item) => !linePattern.test(item.lineItemId)),
    )
  )
    throw new ShopperError(
      "Use the order and item IDs from this store's purchase list.",
    );
}

function parseQuoteInput(input: unknown) {
  const parsed = quoteInputSchema.safeParse(input);
  if (!parsed.success)
    throw new ShopperError(
      parsed.error.issues.find((issue) => issue.code === "custom")?.message ??
        "Check the order IDs, product names and quantities. Use only the fields listed for this tool.",
    );
  return parsed.data;
}

export function basketFromInput(
  input: unknown,
  available: ReturnableOrder[] = [],
  shop = "",
  inWindow?: (order: ReturnableOrder) => boolean,
): OrderSelection[] {
  const raw = parseQuoteInput(input);
  const orders =
    raw.orders ??
    (raw.returning
      ? resolveReturning(raw.returning, available, inWindow)
      : [{ orderId: raw.orderId!, items: raw.items! }]);
  checkPlatformIds(orders, shop);
  if (orders.length > MAX_ORDERS)
    throw new ShopperError(`A return can hold at most ${MAX_ORDERS} orders.`);
  if (new Set(orders.map((order) => order.orderId)).size !== orders.length)
    throw new ShopperError("Each order can appear only once in a return.");
  if (
    orders.reduce((count, order) => count + order.items.length, 0) >
    MAX_BASKET_ITEMS
  )
    throw new ShopperError(`A return can hold at most ${MAX_BASKET_ITEMS} items.`);
  return orders;
}

const MONEY = /^-?\d+(\.\d{1,6})?$/;
const micros = (amount: string) => {
  if (!MONEY.test(amount))
    throw new ShopperError(
      "Shopify returned an invalid amount. Nothing was submitted.",
    );
  const negative = amount.startsWith("-");
  const [whole, fraction = ""] = amount.replace("-", "").split(".");
  const value = BigInt(whole + fraction.padEnd(6, "0"));
  return negative ? -value : value;
};
const decimalPlaces = (amount: string) => (amount.split(".")[1] ?? "").length;
const formatMicros = (value: bigint, places: number) => {
  const negative = value < 0n;
  const scaled = (negative ? -value : value) / 10n ** BigInt(6 - places);
  const digits = scaled.toString().padStart(places + 1, "0");
  const whole = digits.slice(0, digits.length - places);
  const fraction = places ? `.${digits.slice(digits.length - places)}` : "";
  return `${negative ? "-" : ""}${whole}${fraction}`;
};

// Totals only add up within one currency; orders paid in different currencies
// are returned separately rather than summed into a meaningless figure.
export function addMoney(
  values: Array<{ amount: string; currencyCode: string }>,
) {
  const [first] = values;
  if (!first) throw new ShopperError("There is nothing to add up.");
  if (values.some((value) => value.currencyCode !== first.currencyCode))
    throw new ShopperError(
      "Those orders were paid in different currencies, so they need separate returns.",
    );
  const places = Math.max(
    2,
    ...values.map((value) => decimalPlaces(value.amount)),
  );
  return {
    amount: formatMicros(
      values.reduce((total, value) => total + micros(value.amount), 0n),
      places,
    ),
    currencyCode: first.currencyCode,
  };
}

const signedQuoteSchema = z.object({
  postageRevision: z.string().uuid().optional(),
  version: z.literal(1),
  id: z.string().uuid(),
  shop: z.string(),
  subject: z.string(),
  expiresAt: z.number(),
  issuedAt: z.number().optional(),
  expectedRefund: moneySchema,
  // Fail closed: a quote missing this field (an older or malformed token)
  // must not parse as submittable.
  submissionAvailable: z.boolean().optional().default(false),
  // Quotes signed before refund timing existed were all immediate.
  refundTiming: z
    .enum(["IMMEDIATE", "ON_RECEIPT"])
    .optional()
    .default("IMMEDIATE"),
  // Tokens signed before baskets existed carry one order at the top level.
  orderId: orderIdSchema.optional(),
  items: returnItemsSchema.optional(),
  orders: z.array(signedOrderSchema).min(1).max(MAX_ORDERS).optional(),
});

function authenticatedQuote(token: string, shop: string, subject: string) {
  const quote = signedQuoteSchema.parse(verifyQuoteSignature(token));
  const orders =
    quote.orders ??
    (quote.orderId && quote.items
      ? [
          {
            orderId: quote.orderId,
            items: quote.items,
            expectedRefund: quote.expectedRefund,
          },
        ]
      : []);
  if (!orders.length)
    throw new ShopperError("This quote has no items. Request a new quote.");
  if (quote.shop !== shop || quote.subject !== subject)
    throw new ShopperError("This quote belongs to a different customer or store.");
  checkPlatformIds(orders, shop);
  return { ...quote, orders };
}

function assertUnexpired(expiresAt: number, now = Date.now()) {
  if (expiresAt <= now)
    throw new ShopperError(
      "This quote expired. Check return status before requesting a new quote.",
    );
}

export function readBoundQuote(
  token: string,
  shop: string,
  subject: string,
  now = Date.now(),
) {
  const quote = authenticatedQuote(token, shop, subject);
  assertUnexpired(quote.expiresAt, now);
  return quote;
}

// Fee subtotals are shown only; they are already deducted from the refund, so
// their sign never feeds an amount calculation.
const displayedFee = (money?: { amount: string; currencyCode: string }) =>
  money && MONEY.test(money.amount) && Number(money.amount) !== 0
    ? {
        amount: money.amount.replace(/^-/, ""),
        currencyCode: money.currencyCode,
      }
    : null;

const totalFee = (
  fees: Array<{ amount: string; currencyCode: string } | null>,
) => {
  const present = fees.filter(
    (fee): fee is { amount: string; currencyCode: string } => fee !== null,
  );
  return present.length ? addMoney(present) : null;
};

export async function createReturnQuote(
  shop: string,
  customerToken: CustomerAccess,
  input: unknown,
  checkPayment = assertOriginalPayment,
  postageRevision?: string,
) {
  const parsed = parseQuoteInput(input);
  const issuedAt = Date.now();
  const { customerId, orders } = await getReturnableOrders(shop, customerToken);
  // Resolved against the customer's own orders, so a product name can only
  // ever mean something they actually bought.
  const policy = await effectivePolicy(shop,await prisma.storePolicy.findUnique({ where: { shop } }));
  const selections = basketFromInput(
    parsed,
    orders,
    shop,
    (order) =>
      !policy?.automaticRefundsEnabled ||
      Date.now() - Date.parse(order.processedAt) <=
        policy.returnWindowDays * 86_400_000,
  );
  // Installing Gooper.io enables estimates. Automatic payment authorization is
  // separate and is still rechecked by the submission service.
  // A price check follows the same rules, so it never prices a refund the store can't make.
  const refundsOn = Boolean(policy?.automaticRefundsEnabled);
  const submissionAvailable = refundsOn && !parsed.checkOnly;
  const refundTiming = refundTimingOf(policy?.refundTiming);
  const priced = [];
  for (const selection of selections) {
    const order = orders.find((entry) => entry.id === selection.orderId);
    if (!order)
      throw new ShopperError(
        "That order is not available in your authenticated account.",
      );
    const age = (Date.now() - Date.parse(order.processedAt)) / 86_400_000;
    if (!Number.isFinite(age))
      throw new ShopperError("Shopify did not provide a valid purchase date.");
    if (policy?.automaticRefundsEnabled && age > policy.returnWindowDays)
      throw new ShopperError(
        `Order ${merchantLabel(order.name)} is outside the store's ${policy.returnWindowDays}-day automatic return window.`,
      );
    await withReturnOrderLock(shop, order.id, (tx) =>
      assertNoUnresolvedReturn(
        shop,
        order.id,
        selection.items,
        undefined,
        new Date(issuedAt),
        tx,
      ),
    );
    const available = order.returnInformation.returnableLineItems.nodes;
    for (const item of selection.items) {
      if (
        item.quantity >
        (available.find((entry) => entry.lineItem.id === item.lineItemId)
          ?.quantity ?? 0)
      )
        throw new ShopperError(
          `An item or quantity chosen from order ${merchantLabel(order.name)} is not currently returnable.`,
        );
    }
    // Items Gooper already paid this customer for can't be refunded again.
    if (
      fundedConflict({
        items: selection.items,
        funded: await reservedFundedUnits(shop, order.id),
        returnable: new Map(
          available.map((entry) => [entry.lineItem.id, entry.quantity]),
        ),
      })
    )
      throw new ShopperError(
        `Some of the items chosen from order ${merchantLabel(order.name)} were already refunded to you through Gooper, so they can't be refunded again.`,
      );
    const calculation = await calculateReturn(
      shop,
      customerToken,
      order,
      selection.items,
    );
    if (refundsOn || isWixStore(shop))
      await checkPayment(
        shop,
        order.id,
        refundFromReturnTotal(
          calculation.financialSummary.returnTotalSet.presentmentMoney,
        ),
        undefined,
        selection.items,
      );
    // A signed-in quote shows the fees and final-sale rules Shopify itself
    // applies; pause verified links if Gooper.io's saved rules would miss them.
    if (typeof customerToken === "string" && policy)
      await noteReturnRulesDrift(shop, policy, order, calculation);
    priced.push({
      order,
      available,
      items: selection.items,
      expectedRefund: refundFromReturnTotal(
        calculation.financialSummary.returnTotalSet.presentmentMoney,
      ),
      policyAmount: refundFromReturnTotal(
        calculation.financialSummary.returnTotalSet.shopMoney,
      ),
      returnFees: {
        restocking: displayedFee(
          calculation.financialSummary.restockingFeeSubtotalSet
            ?.presentmentMoney,
        ),
        returnShipping: displayedFee(
          calculation.financialSummary.returnShippingFeeSubtotalSet
            ?.presentmentMoney,
        ),
      },
    });
  }

  const expectedRefund = addMoney(priced.map((entry) => entry.expectedRefund));
  const policyAmount = addMoney(priced.map((entry) => entry.policyAmount));
  if (refundsOn && policy && policyAmount.currencyCode !== policy.currencyCode)
    throw new ShopperError(
      `This store's automatic-refund policy is configured for ${policy.currencyCode}, but its Shopify currency is ${policyAmount.currencyCode}. Nothing was submitted.`,
    );
  if (
    refundsOn &&
    policy &&
    moneyIsAbove(policyAmount.amount, policy.maxAutoRefundAmount)
  ) {
    throw new ShopperError(
      `This amount is outside the store's automatic-refund limit: ${policyAmount.amount} ${policyAmount.currencyCode}, compared with the ${policy.maxAutoRefundAmount} ${policy.currencyCode} maximum. Nothing was submitted.`,
    );
  }

  // A plain string: the id travels through drafts and tool arguments, not only
  // through crypto.randomUUID's literal type.
  const quoteId: string = randomUUID();
  const quote = {
    version: 1 as const,
    id: quoteId,
    ...(submissionAvailable && postageRevision ? { postageRevision } : {}),
    shop,
    issuedAt,
    orders: priced.map((entry) => ({
      orderId: entry.order.id,
      items: entry.items,
      expectedRefund: entry.expectedRefund,
    })),
    expectedRefund,
    submissionAvailable,
    refundTiming,
    subject: customerIdentityHash(customerId),
    expiresAt: Date.now() + QUOTE_LIFETIME_MS,
  };
  const instructions = returnInstructionsSentence(policy?.returnInstructions);
  const orderViews = priced.map((entry) => ({
    orderId: entry.order.id,
    orderName: merchantLabel(entry.order.name),
    items: entry.items.map((item) => ({
      ...item,
      title: merchantLabel(
        entry.available.find(
          (candidate) => candidate.lineItem.id === item.lineItemId,
        )!.lineItem.presentmentTitle,
      ),
    })),
    expectedRefund: entry.expectedRefund,
    returnFees: entry.returnFees,
  }));

  return {
    orders: orderViews,
    // Single-order callers keep the fields they already read; a basket shows
    // every order's name and its items together.
    orderId: orderViews[0].orderId,
    orderName: orderViews.map((view) => view.orderName).join(", "),
    items: orderViews.flatMap((view) =>
      view.items.map((item) => ({ ...item, orderName: view.orderName })),
    ),
    expectedRefund,
    submissionAvailable,
    refundTiming,
    // The short id confirm_return takes; the signed token is what actually
    // authorizes the submission, and callers that hold it may send it instead.
    quoteId,
    quoteToken: signQuote(quote),
    expiresAt: new Date(quote.expiresAt).toISOString(),
    nextStep: submissionAvailable
      ? "Show the exact items, quantities, any return fees, refund amount and refund timing to the customer. Submit only after their explicit confirmation."
      : refundsOn
        ? "This was a price check. Nothing was submitted. To return it, request a new quote and confirm it."
        : "This is a quote only. Contact the merchant to approve and complete the return. No return request has been sent and this estimate does not establish approval under the merchant's policy.",
    paymentMethod: !submissionAvailable
      ? "Estimate only. No refund has been issued."
      : refundTiming === "ON_RECEIPT"
        ? "Original payment method, refunded after the store receives the returned items. Bank posting time is not guaranteed to be immediate."
        : "Original payment method, refunded as soon as the return is confirmed, before the items are shipped back. Bank posting time is not guaranteed to be immediate.",
    returnFees: {
      restocking: totalFee(
        orderViews.map((view) => view.returnFees.restocking),
      ),
      returnShipping: totalFee(
        orderViews.map((view) => view.returnFees.returnShipping),
      ),
    },
    returnShipping:
      (submissionAvailable
        ? isWixStore(shop)
          ? "A return is opened for each order after confirmation."
          : postageRevision
            ? "After confirmation, Gooper automatically checks prepaid label eligibility using your original shipping address and shares shipping details with EasyPost and the carrier. Wait for label status before mailing. No additional refund deduction."
            : "A return is opened for each order after confirmation. The store may add return shipping labels in Shopify."
        : refundsOn
          ? "No return has been opened and no shipping label has been created."
          : "Contact the merchant for return approval. No shipping label has been created.") +
      instructions,
  };
}

// A quote never opens a return or issues a refund, even if it can later be
// submitted. Give every assistant an explicit status, not just an amount.
export function chatQuoteNextStep(
  quote: { submissionAvailable: boolean },
  canSubmit = true,
  checkOnly = false,
) {
  if (checkOnly)
    return {
      returnSubmitted: false,
      refundSubmitted: false,
      submissionAvailable: false,
      needsConfirmation: false,
      nextStep:
        "Show the estimate, fees and timing. No refund has been sent. Stop without asking for confirmation." +
        (canSubmit
          ? " If the shopper later asks to return it, call quote_return again without checkOnly, show that quote and ask for a yes."
          : " To return it, the shopper uses the store's returns page or contacts the store."),
    };
  return {
    returnSubmitted: false,
    refundSubmitted: false,
    submissionAvailable: quote.submissionAvailable && canSubmit,
    needsConfirmation: quote.submissionAvailable && canSubmit,
    nextStep: quote.submissionAvailable
      ? canSubmit
        ? 'State that this is a quote and no refund has been sent. Explain it conversationally, never as JSON or a code block. For one item, say something like: "Your estimated refund for [item] from [store] is [amount and currency]. No refund has been sent. Want me to go ahead?" State any fees and whether the refund would be issued on submission or after the store receives the item. Do not promise an arrival date unless provided. For several items, use a short list grouped by order, then the total and one question. If they only asked to check or said not to submit, stop without asking for confirmation. After a clear yes to an eligible return, briefly say you\'re submitting the return and call confirm_return. Ask nothing else.'
        : "Show the expected refund, currency, items and any fees as a quote only. No return was submitted and no refund has been sent. The shopper must use the store's returns page or contact the store to continue. Do not ask to confirm or offer to submit in chat."
      : "This is a quote only: no return was submitted and no refund has been sent. Nothing was queued for review. If this was only a price check and the shopper now wants to return it, request a new quote without checkOnly. Otherwise the customer can contact the store directly. Share the store's return instructions or policy when provided and stop. Do not call confirm_return.",
  };
}

type SubmittedOrder = {
  orderId: string;
  orderName: string | null;
  status: string;
  returnId: string | null;
  refundId: string | null;
  amount: string | null;
  currencyCode: string | null;
  refundStatus: string | null;
  title: string;
  message: string;
};

type Owner = { shop: string; customerSubjectHash: string };

function savedOrder(record: AgentReturn): SubmittedOrder {
  const {
    orderId,
    orderName,
    status,
    returnId,
    refundId,
    amount,
    currencyCode,
    refundStatus,
  } = record;
  return {
    orderId,
    orderName: orderName ? merchantLabel(orderName) : null,
    status,
    returnId,
    refundId,
    amount,
    currencyCode,
    refundStatus,
    ...describeRefundProgress(record),
  };
}

function summarize(
  quoteId: string,
  submitted: SubmittedOrder[],
  incomplete = false,
) {
  const [first] = submitted;
  const basket = submitted.length > 1 || incomplete;
  const statuses = new Set(submitted.map((order) => order.status));
  const status = statuses.size === 1 && !incomplete ? first.status : "PARTIAL";
  const refunded = submitted.filter(
    (
      order,
    ): order is SubmittedOrder & { amount: string; currencyCode: string } =>
      Boolean(
        order.refundId &&
        order.amount &&
        order.currencyCode &&
        ["REFUND_SUBMITTED", "REFUND_RECORDED"].includes(order.status) &&
        !["FAILED", "MISMATCH"].includes(order.refundStatus ?? ""),
      ),
  );
  const total = refunded.length ? addMoney(refunded) : null;
  const summary =
    status === "PARTIAL"
      ? {
          title: "Check each order",
          message:
            "The orders have different outcomes. Review the recorded results below. Check with the store about any missing orders before trying again. Do not repeat a submitted return.",
        }
      : { title: first.title, message: first.message };
  return {
    quoteId,
    status,
    orders: submitted,
    orderId: first.orderId,
    orderName:
      submitted
        .map((order) => order.orderName)
        .filter(Boolean)
        .join(", ") || null,
    returnId: basket ? null : first.returnId,
    refundId: basket ? null : first.refundId,
    amount: total?.amount ?? null,
    currencyCode: total?.currencyCode ?? null,
    refundStatus: basket ? null : first.refundStatus,
    paymentMethod: "Original payment method",
    ...summary,
  };
}

// Records outlive drafts. Only the authenticated owner may replay them. A
// partial basket never authorizes a second attempt on a missing order.
export async function replaySavedQuote(
  context: Owner,
  quoteId: string,
  expectedOrders?: number,
) {
  if (!z.string().uuid().safeParse(quoteId).success) return null;
  const records = await prisma.agentReturn.findMany({
    where: {
      shop: context.shop,
      customerSubjectHash: context.customerSubjectHash,
      OR: [
        { idempotencyKey: quoteId },
        { idempotencyKey: { startsWith: `${quoteId}:` } },
      ],
    },
    orderBy: { createdAt: "asc" },
  });
  if (!records.some((row) => row.status !== "NOT_SUBMITTED")) return null;
  const basket = records.some((row) => row.idempotencyKey !== quoteId);
  if (basket && expectedOrders === undefined) {
    const draft = await prisma.returnDraft.findFirst({
      where: {
        shop: context.shop,
        customerSubjectHash: context.customerSubjectHash,
        quoteId,
      },
      select: { quoteSnapshot: true },
    });
    const snapshot = draft?.quoteSnapshot;
    if (
      snapshot &&
      typeof snapshot === "object" &&
      !Array.isArray(snapshot) &&
      Array.isArray(snapshot.orders)
    )
      expectedOrders = snapshot.orders.length;
  }
  // Without the original basket, only individual results can be confirmed.
  return summarize(
    quoteId,
    records.map(savedOrder),
    basket &&
      (expectedOrders === undefined || records.length !== expectedOrders),
  );
}

export async function submitReturnQuote(
  shop: string,
  customerToken: CustomerAccess,
  input: unknown,
  execute = executeAutomaticReturn,
  reauthorize?: () => Promise<void>,
) {
  const { quoteId, quoteToken, customerNote } = confirmInputSchema.parse(input);
  const { customerId, orders } = await getReturnableOrders(shop, customerToken);
  const customerSubjectHash = customerIdentityHash(customerId);
  const quote = authenticatedQuote(quoteToken, shop, customerSubjectHash);
  if (quoteId && quoteId !== quote.id)
    throw new ShopperError(
      "The quote ID and token disagree. Check the saved quote before confirming.",
    );
  if (!quote.submissionAvailable)
    throw new ShopperError(
      "This quote was an estimate only, so nothing was submitted. Request a new quote without checkOnly, show it and ask for a yes. If that is also an estimate only, suggest contacting the store.",
    );
  const replay = await replaySavedQuote(
    { shop, customerSubjectHash },
    quote.id,
    quote.orders.length,
  );
  if (replay) return replay;
  assertUnexpired(quote.expiresAt);
  const basket = quote.orders.length > 1;
  if (basket) {
    const policy = await effectivePolicy(shop,await prisma.storePolicy.findUnique({ where: { shop } }));
    if (
      !policy?.automaticRefundsEnabled ||
      refundTimingOf(policy.refundTiming) !== quote.refundTiming
    )
      throw new ShopperError(
        "The store's refund policy changed. Nothing was submitted. Check the current policy.",
      );
    // A per-order check alone would allow a basket over a newly lowered
    // limit. Reprice in shop currency before the first write, including FX.
    const amounts = [];
    for (const selection of quote.orders) {
      const order = orders.find((order) => order.id === selection.orderId);
      if (!order)
        throw new ShopperError(
          "This order is no longer available. Check return status.",
        );
      const calculation = await calculateReturn(
        shop,
        customerToken,
        order,
        selection.items,
      );
      const total = calculation.financialSummary.returnTotalSet;
      assertConfirmedAmount(
        refundFromReturnTotal(total.presentmentMoney),
        selection.expectedRefund,
      );
      amounts.push(refundFromReturnTotal(total.shopMoney));
    }
    const current = addMoney(amounts);
    if (
      current.currencyCode !== policy.currencyCode ||
      moneyIsAbove(current.amount, policy.maxAutoRefundAmount)
    )
      throw new ShopperError(
        "This basket exceeds the store's current automatic refund limit per request. Nothing was submitted.",
      );
  }
  const submitted: SubmittedOrder[] = [];
  const failures: unknown[] = [];
  for (const selection of quote.orders) {
    const orderName =
      orders.find((order) => order.id === selection.orderId)?.name ?? null;
    const idempotencyKey = basket
      ? `${quote.id}:${selection.orderId.split("/").pop()}`
      : quote.id;
    try {
      if (basket && reauthorize) await reauthorize();
      const result = await execute({
        shop,
        customerToken,
        orderId: selection.orderId,
        items: selection.items,
        expectedRefund: selection.expectedRefund,
        idempotencyKey,
        customerNote,
        refundTiming: quote.refundTiming,
        ...(quote.postageRevision ? { postageRevision: quote.postageRevision } : {}),
        quotedAt: new Date(
          quote.issuedAt ?? quote.expiresAt - QUOTE_LIFETIME_MS,
        ),
      });
      submitted.push(
        savedOrder({ ...result, orderName: result.orderName ?? orderName }),
      );
    } catch (error) {
      // A lost response is not a refusal. Look for the durable attempt before
      // saying anything about whether the order went through.
      const record = await prisma.agentReturn.findUnique({
        where: { shop_idempotencyKey: { shop, idempotencyKey } },
      });
      if (
        record &&
        record.customerSubjectHash === customerSubjectHash &&
        record.orderId === selection.orderId &&
        record.status !== "NOT_SUBMITTED"
      ) {
        if (!basket && record.status === "NEEDS_ATTENTION")
          throw new ShopperError(describeRefundProgress(record).message);
        submitted.push(savedOrder(record));
        continue;
      }
      if (!basket) throw error;
      failures.push(error);
      submitted.push({
        orderId: selection.orderId,
        orderName: orderName ? merchantLabel(orderName) : null,
        status: "NOT_SUBMITTED",
        returnId: null,
        refundId: null,
        amount: null,
        currencyCode: null,
        refundStatus: null,
        title: "Not submitted",
        message: record
          ? "This order was declined. Check with the store before starting another return."
          : "This order's return could not be submitted. Check its status before retrying.",
      });
    }
  }
  if (failures.length === submitted.length) throw failures[0];
  return summarize(quote.id, submitted);
}
