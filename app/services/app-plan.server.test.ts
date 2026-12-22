import assert from "node:assert/strict";
import test from "node:test";

import {
  planSelectionPath,
  planSelectionUrl,
  planStatusFrom,
  requireAppPlan,
} from "./app-plan.server";

const installation = (
  activeSubscriptions: Array<{
    name: string;
    status: string;
    test?: boolean;
    lineItems?: Array<{
      plan: {
        pricingDetails: { __typename: string; price?: { amount: string } };
      };
    }>;
  }>,
  handle: string | null = "gooper-io",
  partnerDevelopment = false,
) => ({
  shop: { plan: { partnerDevelopment } },
  currentAppInstallation: {
    app: { handle },
    activeSubscriptions: activeSubscriptions.map((subscription) => ({
      test: false,
      trialDays: 60,
      currentPeriodEnd: null,
      lineItems: [],
      ...subscription,
    })),
  },
});

test("a store with no subscription has no plan", () => {
  assert.deepEqual(planStatusFrom(installation([])), {
    appHandle: "gooper-io",
    plan: null,
  });
});

test("an active subscription is the store's plan, test charges included", () => {
  assert.deepEqual(
    planStatusFrom(
      installation([{ name: "Starter", status: "ACTIVE", test: true }]),
    ).plan,
    {
      name: "Starter",
      test: true,
      freeDevelopmentTest: false,
      trialDays: 60,
      currentPeriodEnd: null,
    },
  );
});

const recurring = (amount: string) => ({
  plan: {
    pricingDetails: { __typename: "AppRecurringPricing", price: { amount } },
  },
});

test("a $0 development subscription is free to test without the legacy flag", () => {
  const plan = planStatusFrom(
    installation(
      [{ name: "Growth", status: "ACTIVE", lineItems: [recurring("0.00")] }],
      "gooper-io",
      true,
    ),
  ).plan;
  assert.equal(plan?.test, false);
  assert.equal(plan?.freeDevelopmentTest, true);
});

test("free testing requires a development store and known zero recurring prices", () => {
  for (const [partnerDevelopment, lineItems] of [
    [false, [recurring("0.00")]],
    [true, [recurring("49.00")]],
    [true, [recurring("0.00"), recurring("49.00")]],
    [true, []],
    [true, [{ plan: { pricingDetails: { __typename: "AppUsagePricing" } } }]],
    [true, [recurring("invalid")]],
  ] as const) {
    assert.equal(
      planStatusFrom(
        installation(
          [{ name: "Starter", status: "ACTIVE", lineItems: [...lineItems] }],
          "gooper-io",
          partnerDevelopment,
        ),
      ).plan?.freeDevelopmentTest,
      false,
    );
  }
});

test("development stores still need an active subscription", () => {
  assert.equal(planStatusFrom(installation([], "gooper-io", true)).plan, null);
});

test("a subscription that isn't active doesn't count as a plan", () => {
  assert.equal(
    planStatusFrom(installation([{ name: "Growth", status: "PENDING" }])).plan,
    null,
  );
});

test("a missing app handle fails rather than linking to a broken page", () => {
  assert.throws(() => planStatusFrom(installation([], null)), /app handle/);
});

test("decline and reinstall require fresh approval on Shopify's hosted page", async () => {
  const starter = { name: "Starter", status: "ACTIVE" };
  const growth = { name: "Growth", status: "ACTIVE" };
  const snapshots = [
    installation([{ ...starter, status: "DECLINED" }]),
    installation([starter]),
    installation([{ ...growth, status: "DECLINED" }, starter]),
    installation([{ ...starter, status: "CANCELLED" }]),
    installation([]),
    installation([growth]),
  ];
  const redirectResponse = new Response(null, { status: 302 });
  const context = {
    admin: {
      async graphql(query: string) {
        assert.match(query, /query AppPlan/);
        assert.match(query, /currentAppInstallation/);
        assert.doesNotMatch(query, /mutation/);
        return Response.json({ data: snapshots.shift() });
      },
    },
    redirect(url: string, options: { target: "_top" }) {
      assert.equal(url, "shopify://admin/charges/gooper-io/pricing_plans");
      assert.equal(options.target, "_top");
      return redirectResponse;
    },
  };
  const check = (request = new Request("https://example.test/app")) =>
    requireAppPlan(context, request);
  const blocked = () =>
    assert.rejects(check(), (error) => error === redirectResponse);
  await blocked();
  const request = new Request("https://example.test/app");
  const loaders = await Promise.all([check(request), check(request)]);
  assert.deepEqual(
    loaders.map(({ plan }) => plan.name),
    ["Starter", "Starter"],
  );
  assert.equal(snapshots.length, 4);
  // Declining an upgrade preserves the existing active subscription.
  assert.equal((await check()).plan.name, "Starter");
  await blocked();
  await blocked();
  assert.equal((await check()).plan.name, "Growth");
  assert.equal(snapshots.length, 0);
});

test("partial Shopify errors cannot grant access or prompt a new charge", async () => {
  await assert.rejects(
    requireAppPlan(
      {
        admin: {
          graphql: async () =>
            Response.json({
              data: installation([{ name: "Starter", status: "ACTIVE" }]),
              errors: [{ message: "Plan unavailable" }],
            }),
        },
        redirect: () => assert.fail("unexpected plan selection"),
      },
      new Request("https://example.test/app"),
    ),
    /Plan unavailable/,
  );
});

test("plan links open Shopify's hosted plan page for the store", () => {
  assert.equal(
    planSelectionPath("gooper-io"),
    "shopify://admin/charges/gooper-io/pricing_plans",
  );
  assert.equal(
    planSelectionUrl("testing-bl7vdfur.myshopify.com", "gooper-io"),
    "https://admin.shopify.com/store/testing-bl7vdfur/charges/gooper-io/pricing_plans",
  );
});
