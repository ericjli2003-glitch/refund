import assert from "node:assert/strict";
import test from "node:test";
import {
  displayAppPlan,
  fetchPartnerSubscription,
  planSelectionPath,
  planSelectionUrl,
} from "./app-plan.server";

const environment = {
  SHOPIFY_PARTNER_ORG_ID: "123",
  SHOPIFY_APP_GID: "gid://shopify/App/456",
  SHOPIFY_PARTNER_API_ACCESS_TOKEN: "test-only",
};
const shopId = "gid://shopify/Shop/789";
const subscription = {
  app: { id: environment.SHOPIFY_APP_GID },
  shop: { id: shopId },
  items: [{ handle: "growth" }],
  cancelAtEndOfCycle: true,
  currentBillingCycle: { endTime: "2027-01-01T00:00:00Z" },
  trialEndsAt: null,
};
const payload = (value: unknown) => ({ data: { activeSubscription: value } });
const fakeFetch = (response: unknown, status = 200): typeof fetch =>
  async () => Response.json(response, { status });
const isUnavailable = (error: unknown) => error instanceof Response && error.status === 503;

test("active subscriptions use the fixed Partner API endpoint and app/shop IDs", async () => {
  const result = await fetchPartnerSubscription(shopId, environment, async (url, init) => {
    assert.equal(url, "https://partners.shopify.com/123/api/2026-10/graphql.json");
    assert.equal(new Headers(init?.headers).get("X-Shopify-Access-Token"), "test-only");
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body.variables, { appId: environment.SHOPIFY_APP_GID, shopId });
    assert.match(body.query, /activeSubscription\(appId: \$appId, shopId: \$shopId\)/);
    assert.equal(init?.redirect, "error");
    return Response.json(payload({ ...subscription, pendingUpdate: { items: [{ handle: "starter" }] } }));
  });
  assert.deepEqual(displayAppPlan(result), {
    name: "Growth",
    cancelAtEndOfCycle: true,
    currentPeriodEnd: "2027-01-01T00:00:00Z",
  });
});

test("only an explicit null subscription indicates no active plan", async () => {
  assert.equal(await fetchPartnerSubscription(shopId, environment, fakeFetch(payload(null))), null);
  for (const response of [
    {}, { data: {} }, { errors: [{ message: "blocked" }], ...payload(null) },
    payload({ ...subscription, shop: { id: "gid://shopify/Shop/123" } }),
    payload({ ...subscription, app: { id: "gid://shopify/App/987" } }),
  ]) {
    await assert.rejects(fetchPartnerSubscription(shopId, environment, fakeFetch(response)), isUnavailable);
  }
  for (const status of [401, 429, 500]) {
    await assert.rejects(fetchPartnerSubscription(shopId, environment, fakeFetch(payload(null), status)), isUnavailable);
  }
  await assert.rejects(fetchPartnerSubscription(shopId, environment, async () => {
    throw new DOMException("timeout", "TimeoutError");
  }), isUnavailable);
});

test("missing Partner credentials stop the check without a network request", async () => {
  let called = false;
  await assert.rejects(fetchPartnerSubscription(shopId, {}, async () => {
    called = true;
    return Response.json(payload(null));
  }), isUnavailable);
  assert.equal(called, false);
});

test("trials and unknown pricing handles do not produce misleading plan names", () => {
  assert.deepEqual(displayAppPlan({
    ...subscription,
    items: [{ handle: "legacy-plan" }],
    cancelAtEndOfCycle: false,
    currentBillingCycle: null,
    trialEndsAt: "2027-02-01T00:00:00Z",
  }), { name: null, cancelAtEndOfCycle: false, currentPeriodEnd: "2027-02-01T00:00:00Z" });
});

test("plan links open Shopify's hosted plan page for the store", () => {
  assert.equal(planSelectionPath("gooper-io"), "shopify://admin/charges/gooper-io/pricing_plans");
  assert.equal(
    planSelectionUrl("testing-bl7vdfur.myshopify.com", "gooper-io"),
    "https://admin.shopify.com/store/testing-bl7vdfur/charges/gooper-io/pricing_plans",
  );
});
