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
    assert.deepEqual(await policy(), stopped);
    assert.equal((await status(page())).enabled, false);
    assert.equal(calls, priorCalls);
    assert.deepEqual(await otherPolicy(), untouched);
    plan = "none";
    await assert.rejects(
      layout(page()),
      redirected("shopify://admin/charges/gooper/pricing_plans"),
    );
    plan = "active";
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

    const wixSession = {
      identity: { shop: wix, instanceId: wix.slice(4) },
      signedInstance: "test",
    };
    await prisma.storePolicy.create({
      data: {
        shop: wix,
        automaticRefundsEnabled: true,
        returnRulesMismatch: "Check fees",
      },
    });
    await runWixDashboardAction(wixSession, off);
    const wixOff = await prisma.storePolicy.findUniqueOrThrow({
      where: { shop: wix },
    });
    assert.equal(wixOff.automaticRefundsEnabled, false);
    assert.equal(wixOff.returnRulesMismatch, "Check fees");
    console.log(
      "Passed independent authenticated shutoff, plan fallback, stale edits and store isolation.",
    );
  } finally {
    authenticate.admin = original;
    await prisma.storePolicy.deleteMany({ where: { shop: wix } });
  }
}
