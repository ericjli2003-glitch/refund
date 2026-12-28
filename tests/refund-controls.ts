import { readFileSync } from "node:fs";
import { orderWindowLimit } from "../app/services/order-window.server";
import {
  returnPage,
  describeRows,
} from "../app/services/merchant-returns.server";
import {
  canResolveReturn,
  retryApprovedReturn,
} from "../app/services/automatic-return.server";
import { getReturnSession } from "../app/services/return-draft.server";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import prisma from "../app/db.server";
import { authenticate } from "../app/shopify.server";
import {
  action as stop,
  loader as status,
} from "../app/routes/app_.refunds-off";
import { action as save, loader as dashboard } from "../app/routes/app._index";
import { loader as layout } from "../app/routes/app";
import { policyEdits } from "../app/policy-edits";
import { runWixDashboardAction } from "../app/services/wix/wix-dashboard.server";

const page = (body?: FormData, path = "/app") => {
  const url = new URL(path, "https://refund.test");
  return {
    url,
    pattern: path,
    params: {},
    context: {},
    request: new Request(url, body ? { method: "POST", body } : {}),
  };
};

const redirected = (path: string) => (error: unknown) =>
  error instanceof Response && error.headers.get("Location") === path;

// Runs only inside the disposable merchant-onboarding integration suite.
export async function checkRefundControls(shop: string, other: string) {
  const wix = "wix-" + randomUUID();
  const original = authenticate.admin;
  const policy = () =>
    prisma.storePolicy.findUniqueOrThrow({ where: { shop } });
  const otherPolicy = () =>
    prisma.storePolicy.findUniqueOrThrow({ where: { shop: other } });
  let plan: "none" | "fault" | "active" = "none";
  let calls = 0;
  const admin = {
    async graphql(query: string) {
      calls++;
      if (query.includes("DashboardOrders"))
        return Response.json({ data: { nodes: [] } });
      if (query.includes("RefundMerchantDomain"))
        return Response.json({
          data: {
            shop: {
              name: "Demo",
              myshopifyDomain: shop,
              currencyCode: "CAD",
              primaryDomain: { host: shop },
            },
          },
        });
      if (query.includes("RefundDashboardData"))
        return Response.json({
          data: { shop: { currencyCode: "CAD" }, locations: { nodes: [] } },
        });
      if (query.includes("GooperGrantedScopes"))
        return Response.json({
          data: { currentAppInstallation: { accessScopes: [] } },
        });
      if (query.includes("query AutomaticRefundCurrency") && plan === "active")
        return Response.json({
          data: { shop: { currencyCode: "CAD" }, locations: { nodes: [] } },
        });
      assert.match(query, /query AppPlan/);
      if (plan === "fault") throw new Error("Plan lookup failed");
      return Response.json({
        data: {
          shop: { plan: { partnerDevelopment: false } },
          currentAppInstallation: {
            app: { handle: "gooper" },
            activeSubscriptions:
              plan === "active" ? [{ status: "ACTIVE", name: "Starter" }] : [],
          },
        },
      });
    },
  };
  try {
    const before = await prisma.storePolicy.update({
      where: { shop },
      data: {
        returnWindowDays: -1,
        returnLocationId: "retired",
        returnPolicyUrl: "https://old.example/policy",
        finalSaleCollectionIds: ["gid://shopify/Collection/9999"],
        returnShippingFee: "5.00",
        refundTiming: "ON_RECEIPT",
        returnRulesConfirmedAt: null,
        returnRulesMismatch: "Review fees",
      },
    });
    const untouched = await otherPolicy();
    const off = new FormData();
    off.set("intent", "turnRefundsOff");
    off.set("shop", other);
    off.set("returnWindowDays", "-100");
    off.set("automaticRefundsEnabled", "true");
    authenticate.admin = async () => {
      throw new Response(null, { status: 401 });
    };
    await assert.rejects(
      stop(page(off)),
      (e: unknown) => e instanceof Response && e.status === 401,
    );
    assert.deepEqual(await policy(), before);
    authenticate.admin = (async () => ({
      session: { shop },
      admin,
      redirect: (path: string) =>
        new Response(null, { status: 302, headers: { Location: path } }),
    })) as unknown as typeof original;
    await assert.rejects(dashboard(page()), redirected("/app/refunds-off"));
    await assert.rejects(layout(page()), redirected("/app/refunds-off"));
    await assert.rejects(
      layout(page(undefined, "/app?continueToPlan=1")),
      redirected("shopify://admin/charges/gooper/pricing_plans"),
    );
    const draft = new FormData();
    draft.set("automaticRefundsEnabled", "true");
    draft.set("returnWindowDays", "-1");
    draft.set("returnLocationId", "retired");
    draft.set("returnInstructions", "Pack with care");

    const edits = policyEdits(before, draft);
    assert.deepEqual([...edits.keys()].sort(), [
      "intent",
      "returnInstructions",
      "version",
    ]);
    await assert.rejects(
      save(page(edits)),
      redirected("shopify://admin/charges/gooper/pricing_plans"),
    );
    plan = "fault";
    await assert.rejects(dashboard(page()), redirected("/app/refunds-off"));
    await assert.rejects(save(page(edits)), /Plan lookup failed/);
    const priorCalls = calls;
    assert.equal((await status(page())).enabled, true);
    await stop(page(off));
    const stopped = await policy();
    assert.deepEqual(stopped, {
      ...before,
      automaticRefundsEnabled: false,
      updatedAt: stopped.updatedAt,
    });
    await stop(page(off));
    const stoppedAgain = await policy();
    assert.deepEqual(stoppedAgain, {
      ...stopped,
      updatedAt: stoppedAgain.updatedAt,
    });
    assert.ok(stoppedAgain.updatedAt > stopped.updatedAt);
    assert.equal((await status(page())).enabled, false);
    assert.equal(calls, priorCalls);
    assert.deepEqual(await otherPolicy(), untouched);
    plan = "none";
    await assert.rejects(
      layout(page()),
      redirected("shopify://admin/charges/gooper/pricing_plans"),
    );
    plan = "active";
    const originalUrl = process.env.SHOPIFY_APP_URL;
    try {
      process.env.SHOPIFY_APP_URL = "https://refund.test";
      const shown = await dashboard(page());
      assert.equal(shown.policy.verifiedStoreLinks, true);
      assert.equal(shown.linksActive, false);
    } finally {
      if (originalUrl) process.env.SHOPIFY_APP_URL = originalUrl;
      else delete process.env.SHOPIFY_APP_URL;
    }
    await prisma.storePolicy.update({
      where: { shop },
      data: { returnWindowDays: 17 },
    });
    await save(page(edits));
    const after = await policy();
    assert.deepEqual(after, {
      ...stopped,
      returnWindowDays: 17,
      returnInstructions: "Pack with care",
      updatedAt: after.updatedAt,
    });
    assert.equal(orderWindowLimit("read_orders"), 59);
    assert.equal(orderWindowLimit("read_all_orders"), 365);
    edits.set("returnWindowDays", "60");
    const invalidWindow = await save(page(edits));
    assert.ok(
      "field" in invalidWindow && invalidWindow.field === "returnWindowDays",
    );
    edits.set("returnWindowDays", "366");
    assert.ok("error" in (await save(page(edits))));
    assert.deepEqual(await policy(), after);
    const clear = new FormData();
    clear.set("returnInstructions", "");
    clear.set("verifiedStoreLinks", "false");
    await save(page(policyEdits(after, clear)));
    const cleared = await policy();
    assert.equal(cleared.verifiedStoreLinks, false);
    assert.equal(cleared.returnInstructions, null);
    assert.deepEqual(
      cleared.finalSaleCollectionIds,
      before.finalSaleCollectionIds,
    );
    await save(page(policyEdits(cleared, new FormData(), [])));
    assert.deepEqual((await policy()).finalSaleCollectionIds, []);
    assert.equal(cleared.returnRulesMismatch, "Review fees");

    const empty = await policy();
    await save(page(policyEdits(empty, new FormData())));
    assert.deepEqual(
      await policy(),
      empty,
      "no-op does not update the policy timestamp",
    );
    const prepared = await prisma.storePolicy.update({
      where: { shop },
      data: {
        returnLocationId: null,
        returnPolicyUrl: null,
        updatedAt: new Date("2026-01-01"),
      },
    });
    const enable = new FormData();
    enable.set("automaticRefundsEnabled", "true");
    enable.set("confirmRules", "true");
    const pending = policyEdits(prepared, enable);
    await prisma.storePolicy.update({
      where: { shop },
      data: { returnWindowDays: 28 },
    });
    assert.ok("error" in (await save(page(pending))));
    const invalid = await prisma.storePolicy.update({
      where: { shop },
      data: { maxAutoRefundAmount: "invalid" },
    });
    assert.ok("error" in (await save(page(policyEdits(invalid, enable)))));
    const paused = await prisma.storePolicy.update({
      where: { shop },
      data: { maxAutoRefundAmount: "17.00" },
    });
    assert.equal(paused.automaticRefundsEnabled, false);
    assert.equal(paused.returnRulesMismatch, "Review fees");
    await save(page(policyEdits(paused, enable)));
    const active = await policy();
    assert.equal(active.automaticRefundsEnabled, true);
    assert.ok(active.returnRulesConfirmedAt);
    assert.equal(active.returnRulesMismatch, null);
    assert.equal(active.returnWindowDays, 28);
    await stop(page(off));
    assert.ok("error" in (await save(page(policyEdits(paused, enable)))));
    assert.equal((await policy()).automaticRefundsEnabled, false);

    const prefix = randomUUID();
    const testData = Array.from({ length: 12 }, (_, i) => ({
      shop,
      customerSubjectHash: i === 1 ? "older" : "newer",
      orderId: "gid://shopify/Order/" + i,
      orderName: "#" + (100 + i),
      status: i === 0 ? "NEEDS_ATTENTION" : "REFUND_RECORDED",
      refundStatus: i === 1 ? "PENDING" : "SUCCESS",
      amount: "12.00",
      currencyCode: "CAD",
      refundId: i === 1 ? "refund-1" : null,
      returnId: i === 1 ? "return-1" : null,
      createdAt: new Date(1000 * i),
      idempotencyKey: prefix + i,
      requestedLineItems: [{ lineItemId: "l", quantity: 2 }],
    }));
    await prisma.agentReturn.createMany({ data: testData });
    const recent = await returnPage(
      shop,
      false,
      new URL("https://refund.test/app"),
    );
    assert.equal(recent.rows[0].orderName, "#100");
    assert.equal(recent.rows.length, 10);
    assert.equal(
      (
        await returnPage(
          shop,
          false,
          new URL(recent.paging.next!, "https://refund.test"),
        )
      ).rows.length,
      2,
    );
    await prisma.agentReturn.update({
      where: { id: recent.rows[0].id },
      data: { archivedAt: new Date() },
    });
    const remaining = await returnPage(
      shop,
      false,
      new URL(recent.paging.next!, "https://refund.test"),
    );
    assert.equal(remaining.rows.length, 2);
    assert.ok(
      remaining.rows.every((row) => !recent.rows.some((r) => r.id === row.id)),
    );
    const query = await returnPage(
      shop,
      false,
      new URL("https://refund.test/app?q=101"),
    );
    assert.equal(query.rows.length, 1);
    assert.ok(canResolveReturn(query.rows[0]));
    const [detail] = await describeRows(
      {
        graphql: async (q) =>
          Response.json({
            data: q.includes("DashboardOrders")
              ? {
                  nodes: [
                    {
                      id: testData[1].orderId,
                      createdAt: new Date().toISOString(),
                      lineItems: { nodes: [{ id: "l", name: "Shirt" }] },
                    },
                  ],
                }
              : {
                  order: {
                    refunds: [
                      {
                        id: "refund-1",
                        return: { id: "return-1" },
                        totalRefundedSet: {
                          presentmentMoney: {
                            amount: "12.00",
                            currencyCode: "CAD",
                          },
                        },
                        transactions: {
                          nodes: [{ kind: "REFUND", status: "SUCCESS" }],
                          pageInfo: { hasNextPage: false },
                        },
                      },
                    ],
                  },
                },
          }),
      },
      query.rows,
    );
    assert.deepEqual(detail.products, ["2 × Shirt"]);
    const placed = new Date("2026-01-01T12:00:00Z");
    const [waiting] = await describeRows(
      {
        graphql: async () =>
          Response.json({
            data: {
              nodes: [
                {
                  id: query.rows[0].orderId,
                  createdAt: placed.toISOString(),
                  lineItems: { nodes: [] },
                },
              ],
            },
          }),
      },
      [{ ...query.rows[0], refundId: null, status: "AWAITING_ITEM" }],
    );
    assert.equal(waiting.receiveBy, "2026-03-02T12:00:00.000Z");
    assert.equal("customer" in detail, false);
    assert.equal(detail.refundStatus, "SUCCESS");
    const subject = { shop, customerSubjectHash: "newer" };
    assert.equal((await getReturnSession(subject)).submissions.length, 11);
    assert.equal(
      (await getReturnSession({ ...subject, historySubjects: ["older"] }))
        .submissions.length,
      12,
    );
    const pausedAt = new Date(Date.now() - 6 * 60_000);
    const pausedRefund = await prisma.agentReturn.create({
      data: {
        ...testData[0],
        idempotencyKey: randomUUID(),
        status: "RETURN_OPEN",
        refundStatus: null,
        orderName: "#paused",
        returnStatus: "OPEN",
        returnId: "gid://shopify/Return/98",
        updatedAt: pausedAt,
        failureReason: "Shopify is temporarily busy.",
        createdAt: pausedAt,
      },
    });
    await prisma.agentReturn.createMany({
      data: Array.from({ length: 25 }, (_, index) => ({
        ...testData[0],
        idempotencyKey: randomUUID(),
        status: "AWAITING_ITEM",
        refundStatus: null,
        orderName: "#waiting" + index,
        createdAt: new Date(),
      })),
    });
    const top = (await dashboard(page())).agentReturns[0];
    assert.equal(top.id, pausedRefund.id);
    assert.equal(top.stuck, true);
    assert.equal(top.retryable, true);

    for (const refundTiming of ["ON_RECEIPT", "IMMEDIATE"]) {
      const row = await prisma.agentReturn.create({
        data: {
          ...testData[0],
          idempotencyKey: randomUUID(),
          refundStatus: null,
          refundTiming,
          returnId: randomUUID(),
          returnStatus: "OPEN",
        },
      });
      const operations: string[] = [];
      await assert.rejects(
        retryApprovedReturn(shop, row.id, {
          graphql: async (query) => {
            if (query.includes("OrderRefundsForReturn")) {
              operations.push("history");
              return Response.json({ data: { order: { refunds: [] } } });
            }
            if (query.includes("ReturnStatusForRetry")) {
              operations.push("read");
              await prisma.agentReturn.update({
                where: { id: row.id },
                data: { returnStatus: "PROCESSED" },
              });
              return Response.json({
                data: {
                  return: { status: "OPEN", order: { id: row.orderId } },
                },
              });
            }
            throw new Error("Unexpected write");
          },
        }),
        /changed during the retry/,
      );
      assert.deepEqual(operations, ["history", "read"]);
      const kept = await prisma.agentReturn.findUniqueOrThrow({
        where: { id: row.id },
      });
      assert.equal(kept.returnStatus, "PROCESSED");
      assert.equal(kept.status, "NEEDS_ATTENTION");
      assert.equal(kept.refundAttemptedAt, null);
    }
    const resolved = await prisma.agentReturn.create({
      data: {
        ...testData[0],
        status: "RESOLVED",
        archivedAt: new Date(),
        idempotencyKey: randomUUID(),
      },
    });
    const undo = new FormData();
    undo.set("intent", "reopenReturn");
    undo.set("agentReturnId", resolved.id);
    const result = await save(page(undo, "/app?archived=1&page=2"));
    assert.ok(redirected("/app")(result));
    assert.equal(
      (
        await prisma.agentReturn.findUniqueOrThrow({
          where: { id: resolved.id },
        })
      ).archivedAt,
      null,
    );
    const last = await returnPage(
      shop,
      true,
      new URL("https://refund.test/app?archived=1&page=2"),
    );
    assert.equal(last.rows.length, 0);
    assert.ok(last.paging.previous);
    const stamp = new Date();
    await prisma.agentReturn.createMany({
      data: [
        "Shopify approved a smaller quantity than the customer confirmed. No refund was issued.",
        "timeout",
        "Shopify could not verify the full refund through the original payment processor. No payment was submitted; contact the merchant about this return.",
      ].map((failureReason, i) => ({
        ...testData[0],
        idempotencyKey: prefix + "legacy" + i,
        returnId: prefix + "legacy" + i,
        refundStatus: null,
        refundAttemptedAt: stamp,
        updatedAt: stamp,
        failureReason,
      })),
    });
    const sql = readFileSync(
      "prisma/migrations/20261227010000_return_state/migration.sql",
      "utf8",
    ).split(";\n\n")[1];
    await prisma.$executeRawUnsafe(sql);
    const legacy = await prisma.agentReturn.findMany({
      where: { shop, idempotencyKey: { startsWith: prefix + "legacy" } },
      orderBy: { idempotencyKey: "asc" },
    });
    assert.deepEqual(
      legacy.map((row) => !!row.refundAttemptedAt),
      [false, true, false],
    );
    const wixSession = {
      identity: { shop: wix, instanceId: wix.slice(4) },
      signedInstance: "test",
    };
    await prisma.storePolicy.create({
      data: {
        shop: wix,
        automaticRefundsEnabled: true,
        returnRulesMismatch: "Check fees",
        finalSaleCollectionIds: ["saved"],
      },
    });
    await runWixDashboardAction(wixSession, off);
    const wixOff = await prisma.storePolicy.findUniqueOrThrow({
      where: { shop: wix },
    });
    assert.equal(wixOff.automaticRefundsEnabled, false);
    assert.equal(wixOff.returnRulesMismatch, "Check fees");
    const unrelated = new FormData();
    unrelated.set("returnInstructions", "Pack carefully");
    const patch = policyEdits(wixOff, unrelated, undefined);
    assert.equal(patch.has("collectionsEdited"), false);
    assert.equal(patch.has("finalSaleCollectionIds"), false);
    console.log(
      "Passed independent authenticated shutoff, plan fallback, stale edits and store isolation.",
    );
  } finally {
    authenticate.admin = original;
    await prisma.agentReturn.deleteMany({ where: { shop } });
    await prisma.storePolicy.deleteMany({ where: { shop: wix } });
  }
}
