import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import prisma from "../db.server";
import { assertOriginalPayment } from "./original-payment-eligibility.server";
import {
  customerIdentityHash,
  digest,
  randomToken,
  seal,
  signQuote,
  unseal,
  verifyPortalPost,
} from "./customer-security.server";
import {
  assertConfirmedAmount,
  executeAutomaticReturn,
} from "./automatic-return.server";
import {
  confirmInputSchema,
  createReturnQuote,
  readBoundQuote,
  returnItemsSchema,
  submitReturnQuote,
} from "./return-quote.server";
import {
  finishCustomerLogin,
  getCustomerSession,
  startCustomerLogin,
} from "./customer-session.server";
import { getReturnSession, saveReturnQuote } from "./return-draft.server";

process.env.SHOPIFY_API_SECRET ||= "test-secret";
process.env.SHOPIFY_API_KEY ||= "test-key";

// Prisma delegates are proxies without method descriptors; mock their callable
// properties directly and restore them after each test.
function mockDelegate(
  t: TestContext,
  target: object,
  name: string,
  implementation: (...args: never[]) => unknown,
) {
  const original = Reflect.get(target, name);
  const mock = t.mock.fn(implementation);
  Reflect.set(target, name, mock);
  t.after(() => {
    Reflect.set(target, name, original);
  });
  return mock;
}

function mockLock(t: TestContext) {
  mockDelegate(t, prisma, "$transaction", async (run: (tx: typeof prisma) => unknown) => run(prisma));
  mockDelegate(t, prisma, "$executeRaw", async () => 1);
}

test("customer tokens are encrypted and bound to their store and session", () => {
  const token = "private-customer-token";
  const value = seal(token, "session:shop");
  assert.ok(!value.includes(token));
  assert.notEqual(value, seal(token, "session:shop"));
  assert.equal(unseal(value, "session:shop"), token);
  assert.throws(() => unseal(value, "session:other-shop"));
  const parts = value.split(".");
  parts[1] = randomToken();
  assert.throws(() => unseal(parts.join("."), "session:shop"));
});

test("portal writes require same-origin POST, JSON, and the session CSRF token", () => {
  const origin = new URL(process.env.SHOPIFY_APP_URL!).origin;
  const request = (headers: Record<string, string>, method = "POST") =>
    new Request(`${origin}/returns/example.myshopify.com`, { method, headers });
  const valid = {
    Origin: origin,
    "X-Return-CSRF": "session-csrf",
    "Content-Type": "application/json",
  };
  assert.doesNotThrow(() => verifyPortalPost(request(valid), "session-csrf"));
  for (const headers of [
    { ...valid, Origin: "https://evil.test" },
    { ...valid, "X-Return-CSRF": "wrong" },
    { ...valid, "Content-Type": "text/plain" },
  ]) {
    assert.throws(() => verifyPortalPost(request(headers), "session-csrf"));
  }
  assert.throws(() => verifyPortalPost(request(valid, "GET"), "session-csrf"));
});

test("signed quotes reject tampering, expiration, and another customer or store", () => {
  const quote = {
    version: 1,
    id: randomUUID(),
    shop: "example.myshopify.com",
    subject: "customer-a",
    orderId: "gid://shopify/Order/1",
    items: [{ lineItemId: "gid://shopify/LineItem/1", quantity: 1 }],
    expectedRefund: { amount: "14.00", currencyCode: "CAD" },
    expiresAt: Date.now() + 60_000,
  };
  const signed = signQuote(quote);
  assert.equal(readBoundQuote(signed, quote.shop, quote.subject).id, quote.id);
  assert.throws(() =>
    readBoundQuote(signed, "other.myshopify.com", quote.subject),
  );
  assert.throws(() => readBoundQuote(signed, quote.shop, "customer-b"));
  assert.throws(() =>
    readBoundQuote(signed, quote.shop, quote.subject, quote.expiresAt),
  );
  const [body, signature] = signed.split(".");
  const changed = JSON.parse(Buffer.from(body, "base64url").toString());
  changed.expectedRefund.amount = "100.00";
  assert.throws(() =>
    readBoundQuote(
      `${Buffer.from(JSON.stringify(changed)).toString("base64url")}.${signature}`,
      quote.shop,
      quote.subject,
    ),
  );
});

test("return quotes persist as customer-bound resumable drafts without plaintext credentials", async (t) => {
  const context = {
    shop: "example.myshopify.com",
    customerSubjectHash: "customer-a",
  };
  mockLock(t);
  let record: Record<string, unknown> | null = null;
  mockDelegate(
    t,
    prisma.returnDraft,
    "create",
    async ({ data }: { data: Record<string, unknown> }) => {
      record = {
        id: "5ec9fa6c-83c4-49ef-a0ac-5d2cd6f5d19f",
        quoteId: null,
        stage: "PURCHASES_FOUND",
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      return record;
    },
  );
  mockDelegate(
    t,
    prisma.returnDraft,
    "updateMany",
    async ({ data }: { data: Record<string, unknown> }) => {
      record = { ...record, ...data };
      return { count: 1 };
    },
  );
  mockDelegate(t, prisma.returnDraft, "findFirst", async () => record);
  mockDelegate(t, prisma.agentReturn, "findMany", async () => []);
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const quoteToken = signQuote({
    version: 1,
    id: "cc6a89ab-d600-44dd-b917-c1923aa16b44",
    ...context,
    subject: context.customerSubjectHash,
    orderId: "gid://shopify/Order/1",
    items: [{ lineItemId: "gid://shopify/LineItem/1", quantity: 1 }],
    expectedRefund: { amount: "14.00", currencyCode: "CAD" },
    expiresAt: Date.parse(expiresAt),
    submissionAvailable: true,
  });
  const saved = await saveReturnQuote(context, {
    submissionAvailable: true,
    refundTiming: "IMMEDIATE",
    orders: [
      {
        orderId: "gid://shopify/Order/1",
        orderName: "#1001",
        items: [
          {
            lineItemId: "gid://shopify/LineItem/1",
            quantity: 1,
            title: "Snowboard",
          },
        ],
        expectedRefund: { amount: "14.00", currencyCode: "CAD" },
        returnFees: { restocking: null, returnShipping: null },
      },
    ],
    orderId: "gid://shopify/Order/1",
    orderName: "#1001",
    items: [
      {
        lineItemId: "gid://shopify/LineItem/1",
        quantity: 1,
        title: "Snowboard",
        orderName: "#1001",
      },
    ],
    expectedRefund: { amount: "14.00", currencyCode: "CAD" },
    quoteId: "cc6a89ab-d600-44dd-b917-c1923aa16b44",
    quoteToken,
    expiresAt,
    paymentMethod: "Original payment method",
    returnFees: { restocking: null, returnShipping: null },
    returnShipping: "Follow store instructions",
    nextStep: "Review",
  });
  assert.notEqual(saved.sealedQuoteToken, quoteToken);
  assert.ok(!String(saved.sealedQuoteToken).includes(quoteToken));
  const resumed = await getReturnSession(context);
  assert.equal(resumed.status, "quoted");
  assert.equal(resumed.quoteValid, true);
  assert.equal(resumed.quoteToken, quoteToken);
  assert.equal(resumed.submitted, false);
  assert.equal(resumed.correlationId, saved.id);
});

test("confirmation cannot omit affirmative consent or use unsafe quantities", async () => {
  assert.equal(
    confirmInputSchema.safeParse({ quoteToken: "anything" }).success,
    false,
  );
  assert.equal(
    confirmInputSchema.safeParse({
      quoteToken: "anything",
      customerConfirmed: false,
    }).success,
    false,
  );
  await assert.rejects(
    submitReturnQuote("example.myshopify.com", "unused", {
      quoteToken: "anything",
      customerConfirmed: false,
    }),
  );
  const item = { lineItemId: "gid://shopify/LineItem/1", quantity: 1 };
  for (const items of [
    [],
    [item, item],
    [{ ...item, quantity: 0 }],
    [{ ...item, quantity: 1.5 }],
  ]) {
    assert.equal(returnItemsSchema.safeParse(items).success, false);
  }
});

test("the refund guard requires the confirmed amount and currency", () => {
  const amount = { amount: "14.00", currencyCode: "CAD" };
  assert.doesNotThrow(() =>
    assertConfirmedAmount(amount, { ...amount, amount: "14" }),
  );
  for (const actual of [
    { ...amount, amount: "15" },
    { ...amount, currencyCode: "USD" },
    { ...amount, amount: "NaN" },
    { ...amount, amount: "0" },
  ]) {
    assert.throws(() => assertConfirmedAmount(actual, amount));
  }
});

test("OAuth uses PKCE and opaque cookies; wrong-state, cross-shop and replayed callbacks fail", async (t) => {
  const records = new Map<string, Record<string, unknown>>();
  mockDelegate(t, prisma.session, "findFirst", async () => ({
    id: "offline_example",
  }));
  mockDelegate(
    t,
    prisma.customerReturnSession,
    "findUnique",
    async ({ where }: { where: { id: string } }) =>
      records.get(where.id) || null,
  );
  mockDelegate(t, prisma.customerReturnSession, "deleteMany", async () => ({
    count: 0,
  }));
  mockDelegate(
    t,
    prisma.customerReturnSession,
    "create",
    async ({ data }: { data: Record<string, unknown> }) => {
      records.set(data.id as string, data);
      return data;
    },
  );
  mockDelegate(
    t,
    prisma.customerReturnSession,
    "updateMany",
    async ({ where }: { where: { id: string; stateHash: string } }) => {
      const old = records.get(where.id);
      if (!old || old.stateHash !== where.stateHash) return { count: 0 };
      records.set(where.id, { ...old, stateHash: null, sealedState: null });
      return { count: 1 };
    },
  );
  mockDelegate(t, prisma, "$transaction", async (ops: Promise<unknown>[]) =>
    Promise.all(ops),
  );
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      issuer: "https://shopify.com/authentication/1",
      authorization_endpoint:
        "https://shopify.com/authentication/1/oauth/authorize",
      token_endpoint: "https://shopify.com/authentication/1/oauth/token",
      jwks_uri: "https://shopify.com/authentication/1/.well-known/jwks.json",
    }),
  );
  const started = await startCustomerLogin(
    new Request(
      "https://refund.test/customer/login?shop=example.myshopify.com&orderName=%231001",
    ),
  );
  const auth = new URL(started.headers.get("Location")!);
  const setCookie = started.headers.get("Set-Cookie")!;
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
  assert.ok(auth.searchParams.get("nonce"));
  const pending = [...records.values()][0];
  const state = JSON.parse(
    unseal(
      pending.sealedState as string,
      `${pending.id}:example.myshopify.com`,
    ),
  );
  assert.equal(auth.searchParams.get("code_challenge"), digest(state.verifier));
  assert.ok(!setCookie.includes(state.verifier));
  const request = (search: string) =>
    new Request(`https://refund.test/customer/callback?${search}`, {
      headers: { Cookie: setCookie.split(";")[0] },
    });
  await assert.rejects(
    finishCustomerLogin(request("state=wrong&code=unused")),
    (error: unknown) => error instanceof Response && error.status === 400,
  );
  assert.equal(
    await getCustomerSession(request(""), "other.myshopify.com"),
    null,
  );
  const cancelled = `state=${auth.searchParams.get("state")}&error=access_denied`;
  assert.equal((await finishCustomerLogin(request(cancelled))).status, 302);
  await assert.rejects(
    finishCustomerLogin(request(cancelled)),
    (error: unknown) => error instanceof Response && error.status === 400,
  );
});

test("changed quote stops before any return record or Shopify mutation", async (t) => {
  const shop = "guard-test.myshopify.com";
  mockDelegate(t, prisma.storePolicy, "findUnique", async () => ({
    automaticRefundsEnabled: true,
    returnWindowDays: 30,
    currencyCode: "CAD",
    maxAutoRefundAmount: "100.00",
  }));
  mockDelegate(t, prisma.agentReturn, "findUnique", async () => null);
  mockDelegate(t, prisma.fundedEntitlement, "findMany", async () => []);
  const write = mockDelegate(t, prisma.agentReturn, "create", async () => {
    throw new Error("Must not write");
  });
  const requests: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: unknown, init?: RequestInit) => {
      if (!init?.body)
        return Response.json({
          graphql_api: "https://shopify.com/1/customer/api/2026-07/graphql",
        });
      const body = JSON.parse(String(init.body));
      requests.push(body.query);
      if (body.query.includes("CustomerReturnableOrders"))
        return Response.json({
          data: {
            customer: {
              id: "gid://shopify/Customer/1",
              orders: {
                nodes: [
                  {
                    id: "gid://shopify/Order/1",
                    name: "#1001",
                    processedAt: new Date().toISOString(),
                    returnInformation: {
                      returnableLineItems: {
                        nodes: [
                          {
                            lineItem: { id: "gid://shopify/LineItem/1" },
                            quantity: 1,
                          },
                        ],
                      },
                    },
                  },
                ],
              },
            },
          },
        });
      if (body.query.includes("CalculateCustomerReturn"))
        return Response.json({
          data: {
            returnCalculate: {
              financialSummary: {
                returnTotalSet: {
                  presentmentMoney: { amount: "-15.00", currencyCode: "CAD" },
                },
              },
            },
          },
        });
      throw new Error("Unexpected request");
    },
  );
  await assert.rejects(
    executeAutomaticReturn({
      shop,
      customerToken: "test-token",
      orderId: "gid://shopify/Order/1",
      items: [{ lineItemId: "gid://shopify/LineItem/1", quantity: 1 }],
      idempotencyKey: randomUUID(),
      expectedRefund: { amount: "14.00", currencyCode: "CAD" },
      refundTiming: "IMMEDIATE",
    }),
    /amount changed/,
  );
  assert.equal(write.mock.callCount(), 0);
  assert.ok(requests.every((query) => !query.includes("mutation")));
});

test("quotes use Shopify shop money for policy limits without changing customer currency", async (t) => {
  const shop = "currency-test.myshopify.com";
  mockLock(t);
  mockDelegate(t, prisma.agentReturn, "findMany", async () => []);
  const checkPayment = async () => {};
  let automation = true;
  let limit = "100.00";
  let calculatedAmount = "-14.00";
  mockDelegate(t, prisma.storePolicy, "findUnique", async () => ({
    automaticRefundsEnabled: automation,
    returnWindowDays: 30,
    currencyCode: "USD",
    maxAutoRefundAmount: limit,
  }));
  let funded: Array<{ lineItemId: string; quantity: number; shopifyReturnId: string | null }> = [];
  mockDelegate(t, prisma.fundedEntitlement, "findMany", async () => funded);
  const input = {
    orderId: "gid://shopify/Order/1",
    items: [{ lineItemId: "gid://shopify/LineItem/1", quantity: 1 }],
  };
  const writes = mockDelegate(t, prisma.agentReturn, "create", async () => {
    throw new Error("Quoting must not write a return");
  });
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: unknown, init?: RequestInit) => {
      if (!init?.body)
        return Response.json({
          graphql_api: "https://shopify.com/1/customer/api/2026-07/graphql",
        });
      const { query } = JSON.parse(String(init.body));
      assert.ok(!query.includes("mutation"));
      if (query.includes("CustomerReturnableOrders"))
        return Response.json({
          data: {
            customer: {
              id: "gid://shopify/Customer/1",
              orders: {
                nodes: [
                  {
                    id: input.orderId,
                    name: "#1001",
                    processedAt: new Date().toISOString(),
                    returnInformation: {
                      returnableLineItems: {
                        nodes: [
                          {
                            lineItem: {
                              id: input.items[0].lineItemId,
                              presentmentTitle: "Test product",
                            },
                            quantity: 1,
                          },
                        ],
                      },
                    },
                  },
                ],
              },
            },
          },
        });
      return Response.json({
        data: {
          returnCalculate: {
            financialSummary: {
              returnTotalSet: {
                presentmentMoney: {
                  amount: calculatedAmount,
                  currencyCode: "CAD",
                },
                shopMoney: { amount: "-10.00", currencyCode: "USD" },
              },
            },
          },
        },
      });
    },
  );
  // Units Gooper funded with no Shopify return yet leave nothing to quote.
  funded = [{ lineItemId: "gid://shopify/LineItem/1", quantity: 1, shopifyReturnId: null }];
  await assert.rejects(
    createReturnQuote(shop, "test-token", input, checkPayment),
    /already refunded to you through Gooper/,
  );
  funded = [];
  const quote = await createReturnQuote(shop, "test-token", input, checkPayment);
  assert.deepEqual(quote.expectedRefund, {
    amount: "14.00",
    currencyCode: "CAD",
  });
  limit = "9.00";
  await assert.rejects(
    createReturnQuote(shop, "test-token", input, checkPayment),
    /outside.*limit/,
  );
  automation = false;
  const estimate = await createReturnQuote(shop, "test-token", input, checkPayment);
  assert.equal(estimate.submissionAvailable, false, "Installation provides estimates without enabling payments");
  // A quote-only credential must remain non-submittable even if the merchant
  // enables automatic payments later. A fresh quote is required.
  automation = true;
  await assert.rejects(
    submitReturnQuote(shop, "test-token", {
      quoteToken: estimate.quoteToken,
      customerConfirmed: true,
    }),
    /estimate only.*ask for a yes/,
  );
  limit = "100.00";
  for (const amount of ["0.00", "14.00"]) {
    calculatedAmount = amount;
    await assert.rejects(
      createReturnQuote(shop, "test-token", input, checkPayment),
      /no money owed back/,
    );
  }
  calculatedAmount = "invalid";
  await assert.rejects(
    createReturnQuote(shop, "test-token", input, checkPayment),
    /not return a valid refund amount/,
  );
  assert.equal(writes.mock.callCount(), 0);
});

test("a submittable quote always asks the customer once before anything moves", async () => {
  const { chatQuoteNextStep } = await import("./return-quote.server");
  const submittable = chatQuoteNextStep({ submissionAvailable: true });
  assert.equal(submittable.needsConfirmation, true);
  assert.equal(submittable.returnSubmitted, false);
  assert.equal(submittable.refundSubmitted, false);
  assert.match(submittable.nextStep, /no refund has been sent/);
  assert.match(submittable.nextStep, /only asked to check.*stop without asking/);
  // One question, and the return is submitted only after a clear yes.
  assert.match(submittable.nextStep, /Want me to go ahead\?/);
  assert.match(submittable.nextStep, /one question/);
  assert.match(submittable.nextStep, /After a clear yes[^.]*call confirm_return/);
  assert.match(submittable.nextStep, /Ask nothing else/);
  const estimate = chatQuoteNextStep({ submissionAvailable: false });
  assert.equal(estimate.needsConfirmation, false);
  assert.equal(estimate.returnSubmitted, false);
  assert.equal(estimate.refundSubmitted, false);
  assert.match(estimate.nextStep, /Nothing was queued for review/);
  assert.match(estimate.nextStep, /Do not call confirm_return/);
  const chatGpt = chatQuoteNextStep({ submissionAvailable: true }, false);
  assert.equal(chatGpt.submissionAvailable, false);
  assert.equal(chatGpt.needsConfirmation, false);
  assert.equal(chatGpt.refundSubmitted, false);
  assert.match(chatGpt.nextStep, /no refund has been sent/i);
  assert.match(chatGpt.nextStep, /store's returns page|contact/);
  assert.doesNotMatch(chatGpt.nextStep, /Want me to go ahead|confirm_return/);
});

test("a basket takes items from several orders, and totals only within one currency", async () => {
  const { addMoney, basketFromInput } = await import("./return-quote.server");
  const first = { orderId: "gid://shopify/Order/1", items: [{ lineItemId: "gid://shopify/LineItem/1", quantity: 1 }] };
  const second = { orderId: "gid://shopify/Order/2", items: [{ lineItemId: "gid://shopify/LineItem/2", quantity: 2 }] };
  assert.deepEqual(basketFromInput({ orders: [first, second] }), [first, second]);
  // Callers from before baskets existed still send one order beside its items.
  assert.deepEqual(basketFromInput(first), [first]);
  assert.throws(() => basketFromInput({ orders: [first, first] }), /only once/);
  assert.throws(() => basketFromInput({ items: first.items }), /Choose what to return/);
  assert.deepEqual(addMoney([{ amount: "14.00", currencyCode: "CAD" }, { amount: "6.50", currencyCode: "CAD" }]), {
    amount: "20.50",
    currencyCode: "CAD",
  });
  assert.throws(
    () => addMoney([{ amount: "14.00", currencyCode: "CAD" }, { amount: "6.50", currencyCode: "USD" }]),
    /different currencies/,
  );
});

test("one order failing never hides another that already refunded", async (t) => {
  const { signQuote } = await import("./customer-security.server");
  const { submitReturnQuote } = await import("./return-quote.server");
  const shop = "basket-test.myshopify.com";
  let limit = "100.00";
  mockDelegate(t, prisma.storePolicy, "findUnique", async () => ({
    automaticRefundsEnabled: true, currencyCode: "CAD", maxAutoRefundAmount: limit,
  }));
  let recorded: Record<string, unknown> | null = null;
  mockDelegate(t, prisma.agentReturn, "findMany", async () => []);
  mockDelegate(t, prisma.agentReturn, "findUnique", async () => recorded);
  const customerId = "gid://shopify/Customer/1";
  const order = (number: string) => ({
    id: `gid://shopify/Order/${number}`,
    name: `#${number}`,
    processedAt: new Date().toISOString(),
    returnInformation: {
      nonReturnableSummary: null,
      returnableLineItems: {
        nodes: [{ lineItem: { id: `gid://shopify/LineItem/${number}` }, quantity: 1 }],
      },
    },
  });
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    if (!init?.body)
      return Response.json({ graphql_api: "https://shopify.com/1/customer/api/2026-07/graphql" });
    const { query, variables } = JSON.parse(String(init.body));
    if (query.includes("CalculateCustomerReturn")) {
      const value = money(variables.orderId.endsWith("/1") ? "-14.00" : "-6.50");
      return Response.json({ data: { returnCalculate: { financialSummary: {
        returnTotalSet: { presentmentMoney: value, shopMoney: value },
      } } } });
    }
    return Response.json({
      data: { customer: { id: customerId, orders: { nodes: [order("1"), order("2")] } } },
    });
  });
  const money = (amount: string) => ({ amount, currencyCode: "CAD" });
  const quoteToken = signQuote({
    version: 1,
    id: randomUUID(),
    shop,
    subject: customerIdentityHash(customerId),
    submissionAvailable: true,
    refundTiming: "IMMEDIATE",
    expectedRefund: money("20.50"),
    orders: [
      {
        orderId: "gid://shopify/Order/1",
        items: [{ lineItemId: "gid://shopify/LineItem/1", quantity: 1 }],
        expectedRefund: money("14.00"),
      },
      {
        orderId: "gid://shopify/Order/2",
        items: [{ lineItemId: "gid://shopify/LineItem/2", quantity: 1 }],
        expectedRefund: money("6.50"),
      },
    ],
    expiresAt: Date.now() + 600_000,
  });
  const keys: string[] = [];
  const result = await submitReturnQuote(
    shop,
    "customer-token",
    { quoteToken, customerConfirmed: true },
    async ({ orderId, idempotencyKey, expectedRefund }) => {
      keys.push(idempotencyKey);
      if (orderId.endsWith("/2")) throw new Error("Shopify turned this one down");
      return {
        orderId,
        orderName: "#1",
        status: "REFUND_SUBMITTED",
        returnId: "gid://shopify/Return/1",
        refundId: "gid://shopify/Refund/1",
        amount: expectedRefund.amount,
        currencyCode: expectedRefund.currencyCode,
        refundStatus: "PENDING",
      } as Awaited<ReturnType<typeof executeAutomaticReturn>>;
    },
  );
  assert.equal(result.status, "PARTIAL");
  assert.equal(result.orders.length, 2);
  assert.equal(result.orders[0].status, "REFUND_SUBMITTED");
  assert.equal(result.orders[1].status, "NOT_SUBMITTED");
  assert.match(result.orders[1].message, /Check its status before retrying/);
  assert.doesNotMatch(result.orders[1].message, /turned this one down/, "Do not echo raw upstream errors in a basket");
  // Only the order that refunded counts towards the total.
  assert.deepEqual({ amount: result.amount, currencyCode: result.currencyCode }, money("14.00"));
  // Each order carries its own key, so a retry can't refund the first twice.
  assert.equal(new Set(keys).size, 2);
  const confirm = { quoteToken, customerConfirmed: true };
  const lostReply = async () => { throw new Error("Lost response"); };
  recorded = {
    shop, customerSubjectHash: customerIdentityHash(customerId),
    orderId: "gid://shopify/Order/2", orderName: "#2",
    status: "NEEDS_ATTENTION", returnId: "return-2", refundId: null,
    amount: "6.50", currencyCode: "CAD", refundStatus: null,
  };
  const lost = await submitReturnQuote(shop, "customer-token", confirm, lostReply);
  assert.equal(lost.orders[1].status, "NEEDS_ATTENTION");
  assert.equal(lost.orders[1].returnId, "return-2");
  assert.equal(lost.amount, null);
  limit = "20.49";
  await assert.rejects(submitReturnQuote(shop, "customer-token", confirm, lostReply), /basket exceeds/);
  await assert.rejects(submitReturnQuote(shop, "customer-token", { ...confirm, quoteId: randomUUID() }, lostReply), /disagree/);
});

test("platform-specific quote IDs, conflicting forms and unknown fields", async () => {
  const { basketFromInput } = await import("./return-quote.server");
  const shop = `wix-${randomUUID()}`;
  const order = { orderId: randomUUID(), items: [{ lineItemId: randomUUID(), quantity: 1 }] };
  assert.deepEqual(basketFromInput(order, [], shop), [order]);
  assert.throws(() => basketFromInput(order, [], "example.myshopify.com"));
  assert.throws(() => basketFromInput({ ...order, returning: [{ product: "Mug" }] }, [], shop));
  assert.throws(() => basketFromInput({ ...order, orders: [order] }, [], shop));
  assert.throws(() => basketFromInput({ ...order, qty: 2 }, [], shop));
  assert.throws(() => basketFromInput({ ...order, items: [{ ...order.items[0], qty: 2 }] }, [], shop));
  const subject = "test-wix";
  const expectedRefund = { amount: "10.00", currencyCode: "CAD" };
  const token = signQuote({
    id: randomUUID(), version: 1, subject, shop, orders: [{ ...order, expectedRefund }],
    expectedRefund, expiresAt: Date.now() + 60_000,
  });
  assert.equal(readBoundQuote(token, shop, subject).orders[0].orderId, order.orderId);
  assert.throws(() => readBoundQuote(`${token}.`, shop, subject));
});

test("automatic payment eligibility rejects hand payments and depleted captures", async () => {
  const amount = { amount: "25", currencyCode: "CAD" };
  const transaction = {
    manualPaymentGateway: false, gateway: "card", kind: "SALE", status: "SUCCESS",
    amountSet: { presentmentMoney: amount },
  };
  const set = (value: string) => ({ presentmentMoney: { ...amount, amount: value } });
  let owed = "0.00";
  let discrepancy = "0.00";
  const check = (...transactions: unknown[]) => assertOriginalPayment("shop.myshopify.com", "order", amount, {
    graphql: async () => Response.json({ data: { order: {
      transactions, totalOutstandingSet: set(owed), refundDiscrepancySet: set(discrepancy),
    } } }),
  });
  await check(transaction);
  await assert.rejects(check({ ...transaction, manualPaymentGateway: true }), /original payment/);
  await assert.rejects(check({ ...transaction, gateway: "manual" }), /original payment/);
  await assert.rejects(check(transaction, { ...transaction, kind: "REFUND" }), /original payment/);
  owed = "10.00";
  await assert.rejects(check(transaction), /isn't fully paid/);
  // An amount-only refund may leave a balance of its own. That isn't a debt.
  discrepancy = "-10.00";
  await check(transaction);
  owed = "-5.00";
  await check(transaction);
  discrepancy = "-12.50";
  await assert.rejects(check(transaction), /without saying which item/);
  // The store kept a fee on an earlier refund.
  discrepancy = "12.50";
  await check(transaction);
  discrepancy = "unknown";
  await assert.rejects(check(transaction), /original payment/);
});

test("an amount-only refund that matches one returned item stops a bigger return", async () => {
  const money = (amount: string) => ({ presentmentMoney: { amount, currencyCode: "CAD" } });
  const lamp = "gid://shopify/LineItem/1", chair = "gid://shopify/LineItem/2";
  const check = (sent: string, items: Array<[string, number]>, refund = "250.00") => {
    let ids: unknown;
    return assertOriginalPayment("shop.myshopify.com", "order", { amount: refund, currencyCode: "CAD" }, {
      graphql: async (_query: string, options?: { variables?: Record<string, unknown> }) => {
        ids = options?.variables?.lineIds;
        assert.deepEqual(ids, items.map(([id]) => id));
        return Response.json({ data: {
          order: {
            totalOutstandingSet: money("0.00"), refundDiscrepancySet: money(`-${sent}`),
            transactions: [{ manualPaymentGateway: false, gateway: "card", kind: "SALE", status: "SUCCESS", amountSet: money("900.00") }],
          },
          nodes: [
            { id: lamp, discountedUnitPriceAfterAllDiscountsSet: money("100.00") },
            { id: chair, discountedUnitPriceAfterAllDiscountsSet: money("150.00") },
          ],
        } });
      },
    }, items.map(([lineItemId, quantity]) => ({ lineItemId, quantity })));
  };
  const both: Array<[string, number]> = [[lamp, 1], [chair, 1]];
  for (const sent of ["100.00", "90.00", "113.00"])
    await assert.rejects(check(sent, both), /without saying which item/, sent);
  // Both lamps, refunded by hand as one amount.
  await assert.rejects(check("200.00", [[lamp, 2], [chair, 2]], "500.00"), /without saying which item/);
  // Goodwill that matches nothing being returned.
  await check("20.00", both);
  await check("100.00", [[chair, 2]], "300.00");
  // Goodwill on a line of many units.
  await check("250.00", [[lamp, 9]], "900.00");
});
