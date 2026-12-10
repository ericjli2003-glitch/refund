import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { AGENTS_STARTER_TEMPLATE } from "./agents-starter-template";

import {
  hasGooperParagraph,
  policyWithGooperParagraph,
  policyWithoutGooperParagraph,
  publishRefundPolicyParagraph,
  DiscoveryPermissionError,
  discoveryStatus,
  refundPolicyParagraph,
} from "./agent-discovery-publish.server";
import type { AdminGraphql } from "./shopify-admin.server";

process.env.SHOPIFY_APP_URL = "https://gooper.test";

test("the refund policy paragraph goes first, refreshes in place and comes out cleanly", () => {
  const original = "<p>Returns accepted within 30 days.</p>";
  const paragraph = refundPolicyParagraph("snow.myshopify.com");
  assert.match(paragraph, /https:\/\/gooper\.test\/returns\/snow\.myshopify\.com/);
  assert.match(paragraph, /https:\/\/gooper\.test\/mcp/);
  const body = policyWithGooperParagraph(original, paragraph);
  assert.ok(body.startsWith("<p><strong>Returns through Gooper.io:</strong>"));
  assert.ok(hasGooperParagraph(body));
  // Shopify's editor may drop the strong tag; the words still find it.
  const edited = body.replace(/<\/?strong>/g, "");
  assert.equal(policyWithGooperParagraph(edited, paragraph).match(/Returns through Gooper\.io:/g)?.length, 1);
  assert.equal(policyWithoutGooperParagraph(body), original);
  assert.ok(!hasGooperParagraph(original));
});

function fakeAdmin(responses: Array<unknown>, calls: Array<{ query: string; variables?: Record<string, unknown> }>): AdminGraphql {
  return {
    graphql: async (query, options) => {
      calls.push({ query, variables: options?.variables });
      return Response.json(responses.shift());
    },
  };
}

test("a historical theme grant never causes a theme read/write while loading the dashboard", async () => {
  const calls: Array<{ query: string }> = [];
  const admin = fakeAdmin([
    { data: { currentAppInstallation: { accessScopes: [{ handle: "write_themes" }, { handle: "write_legal_policies" }] } } },
    { data: { shop: { shopPolicies: [{ type: "REFUND_POLICY", body: "<p>Original policy.</p>" }] } } },
  ], calls);
  assert.deepEqual(await discoveryStatus(admin), {
    policy: { permission: true, exists: true, published: false, error: null },
  });
  assert.equal(calls.length, 2);
  assert.match(calls[0].query, /currentAppInstallation/);
  assert.match(calls[1].query, /shopPolicies/);
  assert.ok(calls.every(({ query }) => !/themes|themeFiles/.test(query)));
});

test("a missing refund policy permission becomes a clear message", async () => {
  const admin = fakeAdmin(
    [{ errors: [{ message: "Access denied. Required access: write_legal_policies" }] }],
    [],
  );
  await assert.rejects(publishRefundPolicyParagraph(admin, "snow.myshopify.com"), (error) =>
    error instanceof DiscoveryPermissionError && /permission to edit store policies/.test(error.message),
  );
});

test("a store without a refund policy is asked to write one rather than given Gooper.io's text alone", async () => {
  const calls: Array<{ query: string }> = [];
  const admin = fakeAdmin([{ data: { shop: { shopPolicies: [] } } }], calls);
  await assert.rejects(publishRefundPolicyParagraph(admin, "snow.myshopify.com"), /no refund policy yet/);
  assert.equal(calls.length, 1);
});

test("the review config and embedded dashboard offer no direct theme publishing", () => {
  const config = readFileSync("shopify.app.toml", "utf8");
  const route = readFileSync("app/routes/app._index.tsx", "utf8");
  const service = readFileSync("app/services/agent-discovery-publish.server.ts", "utf8");
  assert.doesNotMatch(config + route + service, /write_themes|themeFilesUpsert|themeFilesDelete|refreshAgentsSection/);
  assert.match(route, /discoveryIntent === "publishAgents" \|\| discoveryIntent === "removeAgents"[\s\S]*?throw new Response/);
  assert.match(route, /default path on your storefront is \/apps\/refund\/agents\.md/);
  assert.match(route, /activateAppId=/);
  assert.equal(readFileSync("storefront/templates/agents.md.liquid", "utf8"), AGENTS_STARTER_TEMPLATE);
});
