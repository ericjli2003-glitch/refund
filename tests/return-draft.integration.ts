import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import prisma from "../app/db.server";
import {
  claimIntakeDraft,
  getReturnSession,
  saveReturnQuote,
  markDraftSubmitted,
  restoreDraftQuote,
  sealedQuoteFor,
} from "../app/services/return-draft.server";
import { startReturnIntake, readContinuation } from "../app/services/return-intake.server";
import {
  customerIdentityHash,
  signQuote,
  seal,
} from "../app/services/customer-security.server";
import { unauthenticated } from "../app/shopify.server";
import { executeAutomaticReturn } from "../app/services/automatic-return.server";
import {
  readBoundQuote,
  submitReturnQuote,
} from "../app/services/return-quote.server";

const database = new URL(process.env.DATABASE_URL || "");
assert.ok(["localhost", "127.0.0.1"].includes(database.hostname) && database.pathname === "/refund_ci", "Requires isolated refund_ci PostgreSQL database");
process.env.SHOPIFY_APP_URL = "https://refund.test";
const shop = `draft-${randomUUID()}.myshopify.com`;
const context = {
  shop,
  customerSubjectHash: customerIdentityHash("gid://shopify/Customer/4"),
};
function quote(number: string,lifetime=600_000, postageRevision?:string) {
  const expiresAt = Date.now() + lifetime;
  const items = [{ lineItemId: `gid://shopify/LineItem/${number}`, quantity: 1 }];
  const expectedRefund = { amount: number, currencyCode: "CAD" };
  const value = {
    version: 1, id: randomUUID(), shop, postageRevision, subject: context.customerSubjectHash, submissionAvailable: true,
    orderId: `gid://shopify/Order/${number}`, items,
    orders: [{ orderId: `gid://shopify/Order/${number}`, items, expectedRefund }],
    expectedRefund, expiresAt,
  };
  const shown = items.map(item => ({ ...item, title: `Item ${number}`, orderName: `#${number}` }));
  return { ...value, items: shown, orderName: `#${number}`,
    orders: [{ orderId: `gid://shopify/Order/${number}`, orderName: `#${number}`, items: shown, expectedRefund, returnFees: { restocking: null, returnShipping: null } }],
    quoteId: value.id as string, quoteToken: signQuote(value), expiresAt: new Date(expiresAt).toISOString(), paymentMethod: "Original", refundTiming: "IMMEDIATE" as const, returnFees: { restocking: null, returnShipping: null }, returnShipping: "Store instructions", nextStep: "Stop at quote" };
}
async function checkFreshConfirmation() {
  const originalFetch = globalThis.fetch;
  const originalAdmin = unauthenticated.admin;
  const originalNow = Date.now;
  const now = Date.now();
  const first = quote("14");
  const orderId = first.orderId;
  const lineItem = { id: first.items[0].lineItemId };
  const returned = {
    id: "gid://shopify/Return/1",
    status: "OPEN",
    order: { id: orderId },
  };
  const money = { amount: "14.00", currencyCode: "CAD" };
  const pageInfo = { hasNextPage: false };
  let requests = 0,
    payments = 0;
  const result = (data: unknown) => Response.json({ data });
  const graphql = async (operation: string) => {
    if (operation.includes("OrderReturnsForRecovery"))
      return result({ order: { returns: { nodes: [], pageInfo } } });
    if (operation.includes("ApproveReturnRequest"))
      return result({
        returnApproveRequest: { return: returned, userErrors: [] },
      });
    if (operation.includes("ReturnDetailsForProcessing"))
      return result({
        return: {
          returnLineItems: {
            nodes: [
              {
                id: "gid://shopify/ReturnLineItem/1",
                quantity: 1,
                fulfillmentLineItem: { lineItem },
              },
            ],
          },
          reverseFulfillmentOrders: { nodes: [] },
        },
      });
    if (operation.includes("SuggestedReturnOutcome"))
      return result({
        return: {
          suggestedFinancialOutcome: {
            financialTransfer: {
              amount: { presentmentMoney: money },
              suggestedTransactions: [
                {
                  amountSet: { presentmentMoney: money },
                  gateway: "shopify_payments",
                  parentTransaction: {
                    id: "gid://shopify/OrderTransaction/1",
                    gateway: "shopify_payments",
                    manualPaymentGateway: false,
                  },
                },
              ],
            },
          },
        },
      });
    if (operation.includes("ProcessAutomaticReturn")) {
      payments++;
      return result({ returnProcess: { return: returned, userErrors: [] } });
    }
    if (operation.includes("OrderRefundsForReturn"))
      return result({
        order: {
          refunds: payments
            ? [
                {
                  id: "gid://shopify/Refund/1",
                  return: returned,
                  createdAt: new Date().toISOString(),
                  totalRefundedSet: { presentmentMoney: money },
                  transactions: {
                    nodes: [{ kind: "REFUND", status: "SUCCESS" }],
                    pageInfo,
                  },
                },
              ]
            : [],
        },
      });
    throw new Error("Unexpected admin operation");
  };
  try {
    await prisma.storePolicy.create({
      data: {
        shop,
        automaticRefundsEnabled: true,
        currencyCode: "CAD",
        refundTiming: "IMMEDIATE",
      },
    });
    Reflect.set(unauthenticated, "admin", async () => ({ admin: { graphql } }));
    globalThis.fetch = async (_, init) => {
      if (!init?.body)
        return Response.json({
          graphql_api: "https://shopify.com/1/customer/api/2026-07/graphql",
        });
      const { query } = JSON.parse(String(init.body));
      if (query.includes("CustomerReturnableOrders"))
        return result({
          customer: {
            id: "gid://shopify/Customer/4",
            orders: {
              nodes: [
                {
                  id: orderId,
                  name: "#14",
                  processedAt: new Date().toISOString(),
                  returnInformation: {
                    nonReturnableSummary: null,
                    returnableLineItems: { nodes: [{ lineItem, quantity: 1 }] },
                  },
                },
              ],
            },
          },
        });
      if (query.includes("CalculateCustomerReturn")) {
        const total = { ...money, amount: "-14.00" };
        return result({
          returnCalculate: {
            financialSummary: {
              returnTotalSet: { presentmentMoney: total, shopMoney: total },
            },
            returnLineItems: { nodes: [] },
          },
        });
      }
      if (query.includes("RequestCustomerReturn")) {
        if (++requests === 1) return new Response(null, { status: 429 });
        return result({
          orderRequestReturn: { return: returned, userErrors: [] },
        });
      }
      throw new Error("Unexpected customer operation");
    };
    const confirm = (quoteToken: string) =>
      submitReturnQuote(
        shop,
        "test-customer",
        {
          quoteToken,
          customerConfirmed: true,
        },
        (input) =>
          executeAutomaticReturn({
            ...input,
            checkPayment: async () => {},
            lookupReturnReason: async () =>
              "gid://shopify/ReturnReasonDefinition/1",
          }),
      );
    await saveReturnQuote(context, first);
    await assert.rejects(confirm(first.quoteToken), /Nothing was submitted/);
    assert.equal(requests, 1);
    assert.equal(payments, 0);
    assert.equal((await getReturnSession(context)).quoteValid, false);
    Date.now = () => now + 60_000;
    const revision=randomUUID();
    const fresh = await saveReturnQuote(context, quote("14",600_000,revision));
    assert.equal(await prisma.postageJob.count({where:{record:{shop}}}),0);
    assert.notEqual(fresh.quoteId, first.quoteId);
    await confirm(await sealedQuoteFor(context, fresh.quote.quoteId));
    assert.equal(payments, 1);
    await assert.rejects(sealedQuoteFor(context, first.quoteId), /replaced/);
    await assert.rejects(confirm(first.quoteToken), /new quote/);
    await confirm(fresh.quote.quoteToken);
    const jobs=await prisma.postageJob.findMany({where:{record:{shop}}});
    assert.equal(jobs.length,1);
    assert.equal(jobs[0].revision,revision);
    assert.equal(jobs[0].status,"QUEUED");
    assert.equal(requests, 2);
    assert.equal(payments, 1);
    console.log(
      "Passed fresh confirmation and replay protection after throttling.",
    );
  } finally {
    Date.now = originalNow;
    globalThis.fetch = originalFetch;
    unauthenticated.admin = originalAdmin;
    await prisma.agentReturn.deleteMany({ where: { shop } });
    await prisma.returnDraft.deleteMany({ where: { shop } });
    await prisma.storePolicy.deleteMany({ where: { shop } });
  }
}
try {
  await prisma.session.create({ data: { id: `offline_${shop}`, shop, isOnline: false, state: "test", accessToken: "test-only-never-sent" } });
  await checkFreshConfirmation();
  for (const status of [
    "NEEDS_ATTENTION",
    "NOT_SUBMITTED",
    "REFUND_RECORDED",
  ]) {
    const saved = await saveReturnQuote(context, quote("17"));
    await prisma.agentReturn.create({
      data: {
        ...context,
        orderId: saved.quote.orderId,
        requestedLineItems: [],
        idempotencyKey: saved.quote.quoteId + ":17",
        status,
      },
    });
    assert.equal((await getReturnSession(context)).quoteValid, false);
    const replacement = await saveReturnQuote(context, quote("17"));
    assert.notEqual(replacement.quote.quoteId, saved.quote.quoteId);
  }
  await prisma.agentReturn.deleteMany({ where: { shop } });
  await prisma.returnDraft.deleteMany({ where: { shop } });
  const short=await saveReturnQuote(context,quote("12",15_000));
  const renewed=await saveReturnQuote(context,quote("12"));
  assert.notEqual(renewed.quoteId,short.quoteId);
  assert.ok(Date.parse(renewed.quote.expiresAt)-Date.now()>300000);
  await prisma.returnDraft.deleteMany({where:context});
  const fresh=await Promise.allSettled([saveReturnQuote(context,quote("11")),saveReturnQuote(context,quote("12"))]);
  assert.ok(fresh.some(r=>r.status==="fulfilled"));
  assert.equal(await prisma.returnDraft.count({where:context}),1,"two simultaneous first quotes share one draft");
  await prisma.returnDraft.deleteMany({where:context});
  const input = { merchant: shop, itemName: "Snowboard", idempotencyKey: randomUUID() };
  const intake = await startReturnIntake(input);
  assert.equal(intake.status, "verification_required");
  if (intake.status !== "verification_required") throw new Error("Expected intake");
  const repeated = await startReturnIntake(input);
  assert.equal(repeated.correlationId, intake.correlationId);
  await assert.rejects(startReturnIntake({ ...input, itemName: "Changed" }), error => error instanceof Response && error.status === 409);
  const continuation = readContinuation(new URL(intake.continueUrl).searchParams.get("continuation")!, shop);
  assert.equal(continuation.draftId, intake.correlationId);
  const draftId = intake.correlationId;
  const customer = { ...context, draftId };
  assert.equal((await getReturnSession(customer)).draftActive, false, "Anonymous intake is not readable as customer data");
  await claimIntakeDraft(customer);
  await assert.rejects(claimIntakeDraft({ ...customer, customerSubjectHash: "verified-b" }));
  assert.equal((await getReturnSession(customer)).correlationId, draftId);
  assert.equal((await getReturnSession({ ...customer, customerSubjectHash: "verified-b" })).correlationId, null);
  assert.equal((await getReturnSession({ ...customer, shop: "other.myshopify.com" })).correlationId, null);

  const a = quote("10"), b = quote("20");
  const results = await Promise.allSettled([saveReturnQuote(customer, a), saveReturnQuote(customer, b)]);
  assert.ok(results.some(value => value.status === "fulfilled"));
  const resumed = await getReturnSession(customer);
  const bound = readBoundQuote(resumed.quoteToken!, shop, context.customerSubjectHash);
  assert.equal(bound.orderId, resumed.orderId);
  assert.equal(bound.expectedRefund.amount, resumed.quote?.expectedRefund.amount);
  const chosen = bound.orderId === a.orderId ? a : b;
  const retry = await saveReturnQuote(customer, quote(bound.orderId === a.orderId ? "10" : "20"));
  assert.equal(retry.quote.quoteToken, resumed.quoteToken, "Same selection and amount reuse the current quote key");
  const stored = await prisma.returnDraft.findUniqueOrThrow({ where: { id: draftId } });
  assert.notEqual(stored.sealedQuoteToken, resumed.quoteToken);
  const wrong = bound.orderId === a.orderId ? b : a;
  assert.equal(restoreDraftQuote({ ...stored, sealedQuoteToken: seal(wrong.quoteToken, `return-draft:${draftId}:${shop}`) }, customer), null);

  await prisma.agentReturn.create({ data: { shop, customerSubjectHash: context.customerSubjectHash, orderId: chosen.orderId, requestedLineItems: chosen.items, idempotencyKey: bound.id, status: "NEEDS_ATTENTION" } });
  const newer = await saveReturnQuote(customer, wrong);
  await markDraftSubmitted(customer, { status: "REFUND_SUBMITTED" }, bound.id);
  assert.equal((await prisma.returnDraft.findUniqueOrThrow({ where: { id: draftId } })).quoteId, newer.quoteId);
  assert.equal((await getReturnSession(customer)).submissions[0].status, "NEEDS_ATTENTION");
  await prisma.returnDraft.update({ where: { id: draftId }, data: { expiresAt: new Date(Date.now() - 1) } });
  const expired = await getReturnSession(customer);
  assert.equal(expired.submitted, true);
  assert.equal(expired.status, "NEEDS_ATTENTION");
  assert.equal(expired.quoteValid, false);
  assert.match(expired.recovery, /do not repeat/);
  await prisma.returnDraft.delete({ where: { id: draftId } });
  assert.equal((await getReturnSession(context)).submitted, true, "Removing the draft must not remove submission status");
  console.log("Passed: persistent intake/retry, claim ownership, concurrent quote integrity, stable retry tokens, corrupt token rejection, expiry/replacement/deletion status, quote-scoped completion.");
} finally {
  await prisma.returnDraft.deleteMany({ where: { shop } });
  await prisma.agentReturn.deleteMany({ where: { shop } });
  await prisma.session.deleteMany({ where: { shop } });
  await prisma.$disconnect();
}
