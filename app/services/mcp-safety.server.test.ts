import { refundLimits } from "../refund-limits";
import { customerAccountGraphql, CustomerAccountApiError } from "./customer-account.server";
import test from "node:test";
import { returnsChatStyle } from "./chat-style.server";
import assert from "node:assert/strict";
import { adminData, ShopifyThrottleError } from "./shopify-admin.server";
import { merchantLabel } from "./merchant-label.server";
import { networkIdentity } from "./public-rate-limit.server";
import { websiteHosts } from "./merchant-directory.server";

test("shopify reads retry throttles, writes never repeat", async () => {
  let calls = 0;
  const admin = {
    graphql: async () =>
      ++calls === 1
        ? Response.json({ errors: [{ extensions: { code: "THROTTLED" } }] })
        : Response.json({ data: { ok: true } }),
  };
  assert.deepEqual(
    await adminData(admin, "#graphql\n query Read { shop {id} }", {}, "failed"),
    { ok: true },
  );
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(
    adminData(admin, "mutation Write { create }", {}, "failed"),
    ShopifyThrottleError,
  );
  assert.equal(calls, 1);
  await assert.rejects(
    adminData(
      {
        graphql: async () =>
          new Response(null, { status: 429, headers: { "retry-after": "30" } }),
      },
      "query Read { shop { id } }",
      {},
      "failed",
    ),
    ShopifyThrottleError,
  );
});

test("merchant display labels are bounded and website matching preserves shop namespaces", () => {
  assert.equal(merchantLabel("Book\n\u202e store"), "Book store");
  assert.equal(merchantLabel("a".repeat(100)).length, 80);
  assert.doesNotMatch(merchantLabel("Visit https://phish.example"), /phish/);
  assert.deepEqual(websiteHosts("www.example.com"), [
    "www.example.com",
    "example.com",
  ]);
  assert.deepEqual(websiteHosts("buyer.myshopify.com"), [
    "buyer.myshopify.com",
  ]);
});
test("IPv6 hosts share the same /64 limit and IPv4 mapping", () => {
  assert.equal(
    networkIdentity("2001:db8:1::3"),
    networkIdentity("2001:db8:1::4"),
  );
  assert.notEqual(
    networkIdentity("2001:db8:1::3"),
    networkIdentity("2001:db8:2::3"),
  );
  assert.equal(networkIdentity("::ffff:127.0.0.1"), "127.0.0.1");
});

test("quotes reject unknown and conflicting selections, including nested aliases", async () => {
  const { basketFromInput } = await import("./return-quote.server");
  const line = { lineItemId: "gid://shopify/LineItem/1", quantity: 1 };
  const single = { orderId: "gid://shopify/Order/1", items: [line] };
  for (const input of [
    { ...single, returning: [{ product: "wax" }] },
    { ...single, orders: [single] },
    { returning: [{ product: "wax", qty: 3 }] },
    { ...single, items: [{ ...line, qty: 4 }] },
    { ...single, order: "wrong" },
  ])
    assert.throws(() => basketFromInput(input));
});

test("manual payment is refused before requesting a return", async () => {
  const { assertOriginalPayment } =
    await import("./original-payment-eligibility.server");
  await assert.rejects(
    assertOriginalPayment(
      "test.myshopify.com",
      "order",
      { amount: "10", currencyCode: "CAD" },
      {
        graphql: async (query) => {
          assert.doesNotMatch(query, /mutation/);
          return Response.json({
            data: {
              order: {
                transactions: [
                  {
                    kind: "SALE",
                    status: "SUCCESS",
                    gateway: "manual",
                    manualPaymentGateway: true,
                    amountSet: {
                      presentmentMoney: { amount: "30", currencyCode: "CAD" },
                    },
                  },
                ],
              },
            },
          });
        },
      },
    ),
    /original payment/,
  );
});

test("label punctuation",()=>{assert.equal(merchantLabel("A.Co and B.Ltd"),"A.Co and B.Ltd");assert.doesNotMatch(merchantLabel("www.example.com"),/example/)});

test("customer request reports a retryable response once", async (t) => {
  let writes = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "POST") {
      writes++;
      return new Response(null, { status: 429 });
    }
    return Response.json({graphql_api:"https://shopify.com/customer/api/2026-07/graphql"});
  });
  await assert.rejects(
    customerAccountGraphql("sample-queue.myshopify.com", "test", "mutation ReturnRequest { test }"),
    (e: unknown) => e instanceof CustomerAccountApiError && e.status === 429 && e.rejected,
  );
  assert.equal(writes, 1);
});

test("refund settings use shop currency amounts",()=>{
  assert.equal(refundLimits("JPY").initial,"10000.00");
  assert.equal(refundLimits("KRW").initial,"100000.00");
  assert.ok(refundLimits("KRW").maximum>100000);
  assert.equal(refundLimits("USD").initial,"100.00");
  assert.equal(refundLimits("VND").initial, "2000000.00");
  assert.equal(refundLimits("idr").initial, "1000000.00");
  for (const code of ["VND", "IDR", "LAK", "UZS", "COP", "PYG"]) {
    const { initial, maximum } = refundLimits(code);
    assert.ok(Number(initial) >= 100000 && maximum > Number(initial));
  }
  assert.equal(refundLimits(null).initial, "100.00");
});

test("host instructions fit the client budget", () => {
  assert.ok(returnsChatStyle.length <= 4096);
  assert.match(returnsChatStyle.slice(0, 300), /Never ask for passwords/);
});
