import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import prisma from "../db.server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createCustomerReturnsMcpServer } from "../mcp.server";
import { linkStore } from "./email-verification.server";
import {
  compactMerchantName,
  findStore,
  manualReviewHandoff,
  similarMerchantName,
} from "./merchant-lookup.server";


function mockDelegate(
  t: TestContext,
  target: object,
  name: string,
  implementation: (...args: never[]) => unknown,
) {
  const original = Reflect.get(target, name);
  Reflect.set(target, name, t.mock.fn(implementation));
  t.after(() => Reflect.set(target, name, original));
}

type Profile = { shop: string; name: string; primaryDomain: string };

// Each search gets the next list of profiles; the last list repeats.
function directory(
  t: TestContext,
  profiles: Profile[] | Profile[][],
  installed: string[],
) {
  const searches: unknown[] = [];
  const opportunities: unknown[] = [];
  const pages = Array.isArray(profiles[0]) ? (profiles as Profile[][]) : [profiles as Profile[]];
  mockDelegate(t, prisma.merchantDirectory, "findMany", async (args: never) => {
    searches.push(args);
    return pages[Math.min(searches.length - 1, pages.length - 1)];
  });
  mockDelegate(t, prisma.session, "findMany", async () =>
    installed.map((shop) => ({ shop })),
  );
  mockDelegate(t, prisma.merchantOpportunity, "deleteMany", async () => ({
    count: 0,
  }));
  mockDelegate(t, prisma.merchantOpportunity, "upsert", async (args: never) => {
    opportunities.push(args);
    return {};
  });
  return { searches, opportunities };
}

const SNOW = { shop: "snow.myshopify.com", name: "Snow Supply", primaryDomain: "snowsupply.com" };
const SNOWBOARD = { shop: "board.myshopify.com", name: "Snowboard Hut", primaryDomain: "snowboardhut.com" };

test("an exact listed, installed store is used without asking", async (t) => {
  const { searches, opportunities } = directory(t, [SNOW], [SNOW.shop]);
  const result = await findStore("snow supply");
  assert.equal(result.status, "matched");
  assert.deepEqual(result.merchants, [
    {
      name: "Snow Supply",
      shop: SNOW.shop,
      domain: "snowsupply.com",
      returnPage: "https://refund.test/stores/snow.myshopify.com",
      matchedBy: "name",
    },
  ]);
  assert.equal(result.selectionRequired, false);
  assert.match(result.nextStep, /go ahead with it without asking/);
  const where = (searches[0] as { where: Record<string, unknown> }).where;
  assert.equal(where.discoveryPublished, true);
  assert.equal(opportunities.length, 0);
});

test("several matches are all returned for the customer to choose, never picked", async (t) => {
  const { opportunities } = directory(t, [SNOW, SNOWBOARD], [SNOW.shop, SNOWBOARD.shop]);
  const result = await findStore("snow");
  assert.equal(result.status, "multiple_matches");
  assert.equal(result.selectionRequired, true);
  assert.deepEqual(
    result.merchants.map((merchant) => merchant.shop),
    [SNOW.shop, SNOWBOARD.shop],
  );
  assert.equal(result.returnSubmitted, false);
  assert.equal(opportunities.length, 0);
});

test("a listed store that is no longer installed is not found, and the request stops", async (t) => {
  const { opportunities } = directory(t, [SNOW], []);
  const result = await findStore("Snow Supply");
  assert.equal(result.status, "not_found");
  assert.deepEqual(result.merchants, []);
  assert.match(result.nextStep, /Stop here/);
  assert.equal(opportunities.length, 1);
});

test("searches carrying anything but a business name or website are refused before any lookup", async (t) => {
  const { searches } = directory(t, [SNOW], [SNOW.shop]);
  const result = await findStore("buyer@example.com order 1001");
  assert.equal(result.status, "invalid_query");
  assert.equal(searches.length, 0);
});

const BLUE_SKY = { shop: "bluesky.myshopify.com", name: "Blue Sky Co.", primaryDomain: "blueskyco.com" };
const BLUE_SKIES = { shop: "blueskies.myshopify.com", name: "Blue Skies", primaryDomain: "blueskies.com" };

test("store names compare without spacing, punctuation or filler words", () => {
  assert.equal(compactMerchantName("Blue Sky Co."), "bluesky");
  assert.equal(compactMerchantName("The BlueSky Shop"), "bluesky");
  assert.equal(compactMerchantName("Café & Co"), "cafeand");
  assert.ok(similarMerchantName("bluesky", "Blue Sky Co."));
  assert.ok(similarMerchantName("Blue Skye", "Blue Sky Co."));
  assert.ok(similarMerchantName("Snow Suply", "Snow Supply"));
  // Short names must match exactly; one letter makes a different store.
  assert.ok(!similarMerchantName("Lux", "Lix"));
  assert.ok(!similarMerchantName("Snow Supply", "Snowboard Hut"));
});

test("a misspelled name falls back to similar names, and the customer is asked to confirm", async (t) => {
  const { searches } = directory(t, [[], [], [BLUE_SKY, SNOW]], [BLUE_SKY.shop, SNOW.shop]);
  const result = await findStore("Blu Sky");
  assert.equal(searches.length, 3);
  assert.equal(result.status, "confirm_merchant");
  assert.equal(result.selectionRequired, true);
  assert.deepEqual(result.merchants.map((merchant) => merchant.shop), [BLUE_SKY.shop]);
  assert.equal(result.merchants[0].matchedBy, "similar_name");
  assert.equal(result.question, "Did you mean Blue Sky Co. (blueskyco.com)?");
});

test("a website picks its store even when other names contain the same words", async (t) => {
  directory(t, [BLUE_SKY, BLUE_SKIES], [BLUE_SKY.shop, BLUE_SKIES.shop]);
  const result = await findStore("blueskies.com");
  assert.equal(result.status, "matched");
  assert.deepEqual(result.merchants.map((merchant) => merchant.shop), [BLUE_SKIES.shop]);
  assert.equal(result.merchants[0].matchedBy, "website");
});

test("a unique partial business name still needs a shopper confirmation", async (t) => {
  directory(t, [SNOW], [SNOW.shop]);
  const result = await findStore("Snow Supp");
  assert.equal(result.status, "confirm_merchant");
  assert.equal(result.merchants[0].matchedBy, "partial_name");
  assert.equal(result.question, "Did you mean Snow Supply (snowsupply.com)?");
});

test("an exact name wins over partial matches, but two exact names require a choice", async (t) => {
  const other = { ...SNOW, name: "Snow Supply Outlet", shop: "outlet.myshopify.com" };
  const twin = { ...SNOW, shop: "twin.myshopify.com", primaryDomain: "snowsupply2.com" };
  directory(t, [[SNOW, other], [SNOW, twin]], [SNOW.shop, other.shop, twin.shop]);
  const exact = await findStore("Snow Supply");
  assert.equal(exact.status, "matched");
  assert.deepEqual(exact.merchants.map(({ shop }) => shop), [SNOW.shop]);
  const ambiguous = await findStore("Snow Supply");
  assert.equal(ambiguous.status, "multiple_matches");
  assert.equal(ambiguous.selectionRequired, true);
  assert.match(ambiguous.question ?? "", /snowsupply\.com.*snowsupply2\.com/);
});

const PIED = { shop: "pied.myshopify.com", name: "Pied Piper", primaryDomain: "pied.example" };
const OTHER_PIED = { shop: "other-pied.myshopify.com", name: "Pied Piper", primaryDomain: "other-pied.example" };

test("one extra descriptor suggests Pied Piper without looking at any orders", async (t) => {
  const { opportunities } = directory(t, [[], [], [PIED, SNOW]], [PIED.shop, SNOW.shop]);
  const result = await findStore("Pied Piper Tech");
  assert.equal(result.status, "confirm_merchant");
  assert.equal(result.selectionRequired, true);
  assert.equal(result.question, "Did you mean Pied Piper (pied.example)?");
  assert.deepEqual(result.merchants.map(({ shop }) => shop), [PIED.shop]);
  assert.equal(result.returnSubmitted, false);
  assert.equal(opportunities.length, 0);
  assert.equal(similarMerchantName("Unrelated Pied Piper Tech", "Pied Piper"), false);
  assert.equal(similarMerchantName("Acme Tech", "Acme"), false);
});

test("competing suggested stores ask which website without doing an order lookup", async (t) => {
  directory(t, [[], [], [PIED, OTHER_PIED]], [PIED.shop, OTHER_PIED.shop]);
  const result = await findStore("Pied Piper Tech");
  assert.equal(result.status, "multiple_matches");
  assert.equal(result.selectionRequired, true);
  assert.match("question" in result ? result.question : "", /pied\.example.*other-pied\.example/);
});

test("website mistakes are not converted into fuzzy business-name matches", async (t) => {
  const { searches } = directory(t, [[], [PIED]], [PIED.shop]);
  const result = await findStore("pied-piper-tech.example", { recordFailure: false });
  assert.equal(result.status, "not_found");
  assert.deepEqual(result.merchants, []);
  assert.equal(searches.length, 1);
});

test("MCP find, link and item lookup all pause on a close name before private access", async (t) => {
  // The fixture simulates the initial exact result and then the fuzzy directory
  // scan for each of the three independent calls.
  mockDelegate(t,prisma.agentStoreLink,"findMany",async()=>[]);
  directory(t, [[],[],[PIED], [],[],[],[PIED], [],[],[],[PIED]], [PIED.shop]);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createCustomerReturnsMcpServer({
    authorize: async () => assert.fail("a suggested store must not authorize or query orders"),
    resourceMetadataUrl: "https://refund.test/oauth/resource/stores",
    stores: {
      find: (merchant) => findStore(merchant),
      link: (merchant, email) => linkStore("fixture", merchant, email),
      list: async () => [],
      emails: { list: async () => [], remove: async () => ({}) },
    },
  });
  const client = new Client({ name: "merchant-clarification-test", version: "1" });
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  assert.match(
    client.getInstructions() ?? "",
    /selectionRequired, ask its question and wait/,
  );
  for (const [name, args] of [
    ["find_store", { merchant: "Pied Piper Tech" }],
    ["link_store", { merchant: "Pied Piper Tech" }],
    ["find_returnable_items", { store: "Pied Piper Tech" }],
  ] as const) {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, name);
    const detail = result.structuredContent as Record<string, unknown> | undefined;
    assert.equal(detail?.status, "confirm_merchant", name);
    assert.equal(detail?.selectionRequired, true, name);
    assert.equal(detail?.question, "Did you mean Pied Piper (pied.example)?", name);
    assert.equal(detail?.returnSubmitted, false, name);
  }
});

test("manual review provides only a verified contact route, never an automatic return", async (t) => {
  const { opportunities } = directory(t, [[SNOW], [SNOWBOARD], [], []], [SNOW.shop, SNOWBOARD.shop]);
  const handoff = await manualReviewHandoff("Snow Supply");
  assert.equal(handoff.manualReviewUrl, "https://refund.test/manual-return/snow.myshopify.com");
  assert.equal(handoff.manualReviewUrlPurpose, "instructions_only");
  assert.equal(handoff.submissionAvailable, false);
  assert.match(handoff.nextStep, /support details on their receipt or order confirmation/);
  assert.match(handoff.nextStep, /no form.*cannot submit a request through that link/);
  assert.equal(handoff.merchantContacted, false);
  assert.equal(handoff.returnSubmitted, false);
  assert.equal(handoff.refundSubmitted, false);
  assert.equal((await manualReviewHandoff("Snow")).manualReviewUrl, null);
  assert.equal((await manualReviewHandoff("unknown.example.test")).manualReviewUrl, null);
  assert.deepEqual(opportunities, []);
});
