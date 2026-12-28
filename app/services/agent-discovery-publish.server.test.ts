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

test("the refund policy paragraph goes first, refreshes in place and comes out cleanly", (t) => {
  const originalUrl = process.env.SHOPIFY_APP_URL;
  process.env.SHOPIFY_APP_URL = "https://gooper.test";
  t.after(() => {
    if (originalUrl === undefined) delete process.env.SHOPIFY_APP_URL;
    else process.env.SHOPIFY_APP_URL = originalUrl;
  });
  const original = "<p>Returns accepted within 30 days.</p>";
  const paragraph = refundPolicyParagraph("snow.myshopify.com");
  assert.match(paragraph, /https:\/\/gooper\.test\/returns\/snow\.myshopify\.com/);
  assert.match(paragraph, /https:\/\/gooper\.test\/mcp/);
  const body = policyWithGooperParagraph(original, paragraph);
  assert.ok(body.startsWith("<p><strong>Returns through Gooper.io:</strong>"));
  assert.match(body, /ChatGPT can provide a refund quote or check return status, but cannot submit a return or issue a refund/);
  assert.match(body, /Where supported, Claude can submit an eligible return after you confirm it/);
  assert.ok(hasGooperParagraph(body));
  // Shopify's editor may drop the strong tag; the words still find it.
  const edited = body.replace(/<\/?strong>/g, "");
  assert.equal(policyWithGooperParagraph(edited, paragraph).match(/Returns through Gooper\.io:/g)?.length, 1);
  assert.equal(policyWithoutGooperParagraph(body), original);
  const replaced = "Keep your original shipping receipt.";
  const revised = body
    .replace("Use the storefront return link above to finish.", replaced)
    .replace(/>https:[^<]+<\/a>/, ">our returns page</a>");
  const refreshed = policyWithGooperParagraph(revised, paragraph);
  assert.equal(refreshed.split("Returns through Gooper.io:").length, 2);
  assert.equal(
    policyWithoutGooperParagraph(refreshed),
    "<p>" + replaced + "</p>\n" + original,
  );
  const shared=paragraph.replace("<p>", "<p>Keep this. ").replace("</p>"," And this.</p>");
  assert.equal(policyWithoutGooperParagraph(shared),"<p>Keep this.  And this.</p>");
  assert.equal(policyWithGooperParagraph(shared,paragraph),paragraph+"\n<p>Keep this.  And this.</p>");
  const insert = "Bring <em>your receipt</em>. Opened boxes are final sale.";
  const annotated = paragraph.replace(
    "Where supported,",
    insert + " Where supported,",
  );
  const remaining = "<p>" + insert + "</p>";
  assert.equal(policyWithoutGooperParagraph(annotated), remaining);
  assert.equal(
    policyWithGooperParagraph(annotated, paragraph),
    paragraph + "\n" + remaining,
  );
  assert.equal(policyWithoutGooperParagraph(remaining), remaining);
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

test("the production declaration covers the app embed and proxy without extra hosts", () => {
  const config = readFileSync("shopify.app.toml", "utf8");
  const applicationUrl = config.match(/^application_url = "([^"]+)"$/m)?.[1];
  assert.ok(applicationUrl);
  const origin = new URL(applicationUrl);
  const networkAccess = config.split(/^\[network_access\]\n/m)[1]?.split(/\n(?=\[)/)[0];
  assert.ok(networkAccess, "declare the storefront network policy");
  const entry = (key: string) => {
    const value = networkAccess.match(new RegExp(`^${key} = (\\[.*?\\])$`, "m"))?.[1];
    assert.ok(value, `declare ${key}`);
    return JSON.parse(value);
  };
  assert.deepEqual(entry("allowed_sources"), []);
  assert.deepEqual(entry("allowed_navigation_hosts"), [origin.hostname]);
  assert.ok(readFileSync(
    "extensions/refund-site-tools/snippets/refund-app-origin.liquid",
    "utf8",
  ).includes(`'${origin.origin}'`));
});

test("only the Customer Account scopes used for ownership, order lookup and return requests are configured", () => {
  const expected = ["customer_read_customers", "customer_read_orders", "customer_write_customers"];
  for (const filename of ["shopify.app.toml", ".env.example", "render.yaml", "docs/SHOPIFY_APP_STORE_SUBMISSION.md"]) {
    assert.deepEqual(
      [...new Set(readFileSync(filename, "utf8").match(/\bcustomer_(?:read|write)_[a-z_]+\b/g))].sort(),
      expected,
      filename,
    );
  }
});

test("the review guide documents required and optional scopes separately", () => {
  const guide = readFileSync("docs/SHOPIFY_APP_STORE_SUBMISSION.md", "utf8");
  const config = readFileSync("shopify.app.toml", "utf8");
  const required = config.match(/^scopes = "([^"]+)"/m)?.[1].split(",");
  assert.ok(required && required.length > 0);
  const rows = Array.from(guide.matchAll(/^\| `([a-z_]+)` +\|/gm), m => m[1]);
  assert.deepEqual(rows.sort(), required.sort());
  assert.match(guide, /Optional access[^\n]*`write_legal_policies`/);
  assert.match(guide, /ChatGPT can quote and check status but cannot submit/);
});
