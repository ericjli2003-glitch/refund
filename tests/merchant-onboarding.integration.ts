import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { displayPolicy } from "../app/refund-limits";
import { policyEdits } from "../app/policy-edits";
import { savePolicyEdits } from "../app/services/policy-edits.server";
import { checkRefundControls } from "./refund-controls";
import prisma from "../app/db.server";
import {
  MerchantSelectionRequired,
  resolveStore,
} from "../app/services/return-wording.server";
import {
  findStore,
  lookupMerchant,
  resolveConnectionMerchant,
  searchPublishedMerchants,
} from "../app/services/merchant-lookup.server";
import { refreshInstalledMerchants } from "../app/services/merchant-maintenance.server";
import { loader as profile } from "../app/routes/stores.$shop";
import {
  provisionMerchant,
  resolveMerchant,
  findPublishedMerchants,
} from "../app/services/merchant-directory.server";

const database = new URL(process.env.DATABASE_URL || "");
assert.ok(
  ["localhost", "127.0.0.1"].includes(database.hostname) &&
    database.pathname === "/refund_ci",
  "Requires isolated refund_ci PostgreSQL database",
);
process.env.SHOPIFY_APP_URL = "https://refund.test";
const prefix = `onboarding-${randomUUID()}`;
const shops = [`${prefix}.myshopify.com`, `${prefix}-duplicate.myshopify.com`];
const name = `Demo ${randomUUID()}`;
const admin = (shop: string,host=shop,currencyCode="CAD") =>
  ({
    graphql: async () =>
      Response.json({
        data: {
          shop: {
            myshopifyDomain: shop,
            name,
            currencyCode,
            primaryDomain: { host },
          },
        },
      }),
  }) as Parameters<typeof provisionMerchant>[1];
try {
  for (const shop of shops) {
    await prisma.session.create({
      data: {
        id: `offline_${shop}`,
        shop,
        state: "test",
        isOnline: false,
        accessToken: "test-only-never-sent",
      },
    });
    await provisionMerchant(shop, admin(shop));
  }
  const host=prefix+".example.com";
  await provisionMerchant(shops[0],admin(shops[0],host));
  const moved=await provisionMerchant(shops[1],admin(shops[1],host));
  assert.equal(moved.primaryDomain, host);
  assert.equal(
    (
      await prisma.merchantDirectory.findUniqueOrThrow({
        where: { shop: shops[0] },
      })
    ).primaryDomain,
    shops[0],
  );
  await provisionMerchant(shops[0],admin(shops[0]));
  const policy = await prisma.storePolicy.findUniqueOrThrow({
    where: { shop: shops[0] },
  });
  assert.equal(policy.currencyCode, "CAD");
  assert.equal(policy.automaticRefundsEnabled, false);
  await prisma.storePolicy.update({
    where: { shop: shops[0] },
    data: {
      returnWindowDays: 7,
      maxAutoRefundAmount: "17.00",
      automaticRefundsEnabled: true,
    },
  });
  await provisionMerchant(shops[0], admin(shops[0]));
  const repeated = await prisma.storePolicy.findUniqueOrThrow({
    where: { shop: shops[0] },
  });
  assert.equal(repeated.returnWindowDays, 7);
  assert.equal(repeated.maxAutoRefundAmount, "17.00");
  assert.equal(repeated.automaticRefundsEnabled, true);
  await checkRefundControls(shops[0], shops[1]);
  const shop = shops[1];
  const getPolicy = () =>
    prisma.storePolicy.findUniqueOrThrow({ where: { shop } });
  // Saving one store's settings must leave every other store's alone.
  const neighbour = () =>
    prisma.storePolicy.findUniqueOrThrow({ where: { shop: shops[0] } });
  const neighbourBefore = await neighbour();
  const instructions = new FormData();
  instructions.set("returnInstructions", "Use the blue door");
  await savePolicyEdits(shop, policyEdits(await getPolicy(), instructions), {
    currency: async () => "CAD",
    hosts: async () => [shop],
    collections: async () => {},
  });
  assert.equal((await getPolicy()).returnInstructions, "Use the blue door");
  assert.deepEqual(await neighbour(), neighbourBefore);
  const previous = await getPolicy();
  const reviewed = displayPolicy(previous, "VND");
  const form = new FormData();
  form.set("maxAutoRefundAmount", reviewed.maxAutoRefundAmount);
  form.set("returnShippingFee", reviewed.returnShippingFee);
  const submitted = policyEdits(reviewed, form);
  const checks = {
    currency: async () => "VND",
    hosts: async () => [shop],
    collections: async () => {},
  };
  await assert.rejects(
    savePolicyEdits(shop, submitted, {
      ...checks,
      currency: async () => "USD",
    }),
    /currency changed/,
  );
  await savePolicyEdits(shop, submitted, checks);
  const updated = await getPolicy();
  assert.equal(updated.currencyCode, "VND");
  assert.equal(updated.maxAutoRefundAmount, "2000000.00");
  // A tab that still shows the original currency cannot change either amount.
  for (const [field, value] of [
    ["maxAutoRefundAmount", "300.00"], ["returnShippingFee", "4.00"],
  ]) {
    const oldForm = new FormData();
    oldForm.set(field, value);
    const edits = policyEdits(previous, oldForm);
    assert.equal(edits.get("shownCurrency"), previous.currencyCode);
    await assert.rejects(savePolicyEdits(shop, edits, checks), /Settings have changed/);
    assert.deepEqual(await getPolicy(), updated);
  }
  // A second tab also reviewed the change to VND, before the first save.
  const oldLimit = new FormData();
  oldLimit.set("maxAutoRefundAmount", "1000000.00");
  oldLimit.set("returnShippingFee", "500.00");
  await assert.rejects(
    savePolicyEdits(shop, policyEdits(reviewed, oldLimit), checks),
    /Settings have changed/,
  );
  assert.deepEqual(await getPolicy(),updated);
  const stale = policyEdits(updated, new FormData(), ["one"]);
  await prisma.storePolicy.update({
    where: { shop },
    data: {
      finalSaleCollectionIds: ["two"],
      updatedAt: new Date(updated.updatedAt.getTime() + 10),
    },
  });
  await assert.rejects(
    savePolicyEdits(shop, stale, checks),
    /Settings have changed/,
  );
  assert.deepEqual((await getPolicy()).finalSaleCollectionIds, ["two"]);
  const enable = new FormData();
  enable.set("automaticRefundsEnabled", "true");
  await savePolicyEdits(shop, policyEdits(await getPolicy(), enable), {
    ...checks,
    collections: async () => {
      throw new Error("collection no longer exists");
    },
  });
  assert.equal((await getPolicy()).automaticRefundsEnabled, true);
  assert.deepEqual(
    (await findPublishedMerchants(name)).map((profile) => profile.shop).sort(),
    [...shops].sort(),
    "Installed stores are listed in the directory by default",
  );
  await prisma.merchantDirectory.update({
    where: { shop: shops[1] },
    data: { discoveryPublished: false },
  });
  assert.deepEqual(
    (await findPublishedMerchants(name)).map((profile) => profile.shop),
    [shops[0]],
    "A merchant can hide the store from the directory",
  );
  assert.equal(
    await resolveMerchant(""),
    null,
    "A missing merchant must not select the only published store",
  );
  assert.equal(await resolveMerchant("   "), null);
  assert.equal(
    (await resolveMerchant(`  ${name.toUpperCase()}   STOREFRONT `))?.shop,
    shops[0],
  );
  await provisionMerchant(shops[1], admin(shops[1]));
  assert.equal(
    (await prisma.merchantDirectory.findUniqueOrThrow({ where: { shop: shops[1] } }))
      .discoveryPublished,
    false,
    "Reprovisioning never relists a store the merchant hid",
  );
  await prisma.merchantDirectory.update({
    where: { shop: shops[1] },
    data: { discoveryPublished: true },
  });
  assert.equal(
    await resolveMerchant(name),
    null,
    "Duplicate names must never silently pick a merchant",
  );
  await prisma.session.deleteMany({ where: { shop: shops[1] } });
  assert.equal(
    (await resolveMerchant(name))?.shop,
    shops[0],
    "Uninstalled merchants are excluded",
  );
  // A domain-shaped brand can be offered, but only its actual domain is authoritative.
  const active = await prisma.merchantDirectory.findUniqueOrThrow({where:{shop:shops[0]}});
  for (const label of ["Studio.co","Kaffee.de","famousbrand.com"]) {
    await prisma.merchantDirectory.update({where:{shop:shops[0]},data:{name:label, primaryDomain:"studio-store.com"}});
    const offer = await findStore(label,{recordFailure:false});
    assert.equal(offer.status,"confirm_merchant");
    assert.ok("question" in offer && offer.question.includes("studio-store.com"));
    assert.equal((await lookupMerchant(label)).status,"confirm_merchant");
    assert.equal(await resolveConnectionMerchant("test",label),null);
    await assert.rejects(resolveStore(label),MerchantSelectionRequired);
  }
  await prisma.merchantDirectory.update({where:{shop:shops[1]},data:{primaryDomain:"famousbrand.com"}});
  assert.equal((await findStore("famousbrand.com",{recordFailure:false})).status,"not_found");
  assert.equal(await resolveMerchant("famousbrand.com"),null);
  assert.equal(await resolveConnectionMerchant("test","famousbrand.com"),null);
  await assert.rejects(resolveStore("famousbrand.com"));
  await prisma.merchantDirectory.update({where:{shop:shops[0]},data:{name:active.name,primaryDomain:active.primaryDomain}});
  await prisma.session.deleteMany({ where: { shop: shops[0] } });
  assert.deepEqual(await findPublishedMerchants(name), []);
  // A reserved fixture and an ordinary store with "test" in its domain.
  const fixture = "app-review-8b53d388-r12345-a0-primary.myshopify.com";
  const qa = "testing-bl7vdfur.myshopify.com";
  const regular = "test-" + shops[0];
  const old = new Date(Date.now() - 30 * 86_400_000);
  for (const shop of [fixture, qa, regular]) {
    await prisma.session.create({
      data: {
        id: "offline_" + shop, shop, isOnline: false, state: "test",
        accessToken: "test-only-never-sent", expires: old, lastAuthenticatedAt: null,
      },
    });
    shops.push(shop);
    await provisionMerchant(shop, admin(shop));
  }
  assert.deepEqual((await findPublishedMerchants(name)).map(p => p.shop), [regular]);
  assert.deepEqual((await searchPublishedMerchants(name.slice(0, 14))).map(p => p.shop), [regular]);
  for (const shop of [fixture, qa]) {
    assert.deepEqual(await searchPublishedMerchants(shop), []);
    assert.deepEqual(await findPublishedMerchants(shop), []);
    assert.equal((await resolveMerchant(shop))?.shop, shop);
    await assert.rejects(
      profile({
        request: new Request("https://refund.test/stores/" + shop),
        url: new URL("https://refund.test/stores/" + shop),
        pattern: "/stores/:shop", context: {}, params: { shop },
      }),
      (error: unknown) => error instanceof Response && error.status === 404,
    );
  }
  const refreshed = new Set<string>();
  const refresh = async (shop: string) => { refreshed.add(shop); };
  const sweep = await refreshInstalledMerchants(refresh);
  assert.equal(sweep.deferredReview, 1);
  assert.ok(refreshed.has(regular) && refreshed.has(qa) && !refreshed.has(fixture));
  await prisma.session.update({
    where: { id: "offline_" + fixture },
    data: { lastAuthenticatedAt: new Date() },
  });
  await refreshInstalledMerchants(refresh);
  assert.ok(refreshed.has(fixture));
  assert.equal((await resolveMerchant(fixture))?.shop, fixture);
  console.log("Passed: private fixtures, direct access, dormant deferral and renewed sync.");
  console.log(
    "Passed: automatic provisioning, store currency, preservation of settings, publication scope, alias resolution, ambiguity, uninstall visibility.",
  );
} finally {
  await prisma.merchantDirectory.deleteMany({ where: { shop: { in: shops } } });
  await prisma.storePolicy.deleteMany({ where: { shop: { in: shops } } });
  await prisma.session.deleteMany({ where: { shop: { in: shops } } });
  await prisma.$disconnect();
}
