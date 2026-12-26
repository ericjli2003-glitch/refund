import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createContext, runInContext } from "node:vm";

const asset = readFileSync(new URL("../extensions/refund-site-tools/assets/refund-site-tools.js", import.meta.url), "utf8");
const block = readFileSync(new URL("../extensions/refund-site-tools/blocks/refund-site-tools.liquid", import.meta.url), "utf8");
const fallback = "https://gooper.io/start-return?merchant=review.myshopify.com";

test("the Liquid block loads the tested asset within Shopify's byte limit", () => {
  const schema = JSON.parse(block.match(/{% schema %}([\s\S]*?){% endschema %}/)[1]);
  assert.equal(schema.javascript, "refund-site-tools.js");
  assert.ok(Buffer.byteLength(asset) <= 10_000);
});

function load(initialRoot, {
  blockOptions = {},
  shopOrigin = "https://review.myshopify.com/",
  fetchImpl,
} = {}) {
  const tools = new Map();
  const storage = new Map();
  const listeners = new Map();
  class Element {
    constructor(selector, parent) {
      this.selector = selector;
      this.parent = parent;
      this.attributes = new Map();
    }
    closest(selector) {
      return this.matches(selector) ? this : (this.parent?.closest(selector) ?? null);
    }
    matches(selector) {
      return this.selector === selector;
    }
    setAttribute(name, value) {
      this.attributes.set(name, value);
    }
    getAttribute(name) {
      return this.attributes.get(name) ?? null;
    }
    get href() {
      return this.getAttribute("href");
    }
    set href(value) {
      this.setAttribute("href", value);
    }
  }

  function makeBlock({ portalUrl = fallback, supportsDialog = true, proxyPrefix } = {}) {
    const root = new Element("[data-refund-site-tools]");
    const launcher = new Element("[data-refund-launcher]", root);
    const dialog = new Element("[data-refund-dialog]", root);
    const close = new Element("[data-refund-close]", dialog);
    const link = new Element(".refund-site-tools__account-link", dialog);
    const status = new Element("[data-refund-status]", dialog);
    status.textContent = "Sign in to securely find your orders.";
    const manual = new Element("a", dialog);
    dialog.open = false;
    if (supportsDialog) dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => {
      dialog.open = false;
      listeners.get("close")?.({ target: dialog });
    };
    link.href = fallback;
    launcher.setAttribute("href", fallback);
    launcher.setAttribute("aria-expanded", "false");
    root.dataset = {
      portalUrl,
      hostedIntake:blockOptions.hostedIntake,
      ...(proxyPrefix === undefined ? {} : { proxyPrefix }),
      shopDomain: "review.myshopify.com",
    };
    const elements = [launcher, dialog, close, link, status];
    root.querySelector = (selector) => elements.find((element) => element.matches(selector)) ?? null;
    return { root, launcher, dialog, close, link, manual, status };
  }

  const first = initialRoot ? makeBlock(blockOptions) : undefined;
  const window = { location: new URL(shopOrigin) };
  window.top = window;
  runInContext(asset, createContext({
    Element,
    URL,
    AbortController,
    AbortSignal,
    TextEncoder,
    crypto: webcrypto,
    sessionStorage: {
      getItem: (key) => storage.get(key),
      setItem: (key, value) => storage.set(key, value),
    },
    fetch: fetchImpl,
    window,
    document: {
      querySelectorAll: () => first ? [first.root] : [],
      addEventListener: (type, listener) => listeners.set(type, listener),
      ...(fetchImpl ? {
        modelContext: { registerTool: (tool) => { tools.set(tool.name, tool); } },
      } : {}),
    },
  }));

  function click(target, modifiers = {}) {
    let prevented = false;
    listeners.get("click")({
      target: new Element("span", target),
      preventDefault: () => { prevented = true; },
      ...modifiers,
    });
    return prevented;
  }
  return { first, makeBlock, click, tools };
}

test("the captured app origin strips Shopify's preview snippet comments before building URLs", () => {
  assert.match(block, /capture refund_app_origin[\s\S]*?render 'refund-app-origin'[\s\S]*?endcapture/);
  assert.match(block, /assign refund_app_origin = refund_app_origin \| strip_html \| strip \| default: 'https:\/\/gooper\.io'/);
  assert.match(block, /assign refund_start_url = refund_app_origin \| append:/);
});

test("the rendered launcher is a link to the same return entry point as the dialog", () => {
  assert.match(block, /assign refund_start_url = refund_app_origin \| append: '\/start-return\?merchant=' \| append: refund_merchant/);
  assert.match(block, /<a\s+href="{{ refund_start_url \| escape }}"\s+class="refund-site-tools__launcher"[\s\S]*?data-refund-launcher/);
  assert.match(block, /<a class="refund-site-tools__account-link" href="{{ refund_start_url \| escape }}">/);
});

test("a normal storefront click opens the dialog and close resets the launcher state", () => {
  const { first, click } = load(true);
  assert.equal(click(first.launcher), true);
  assert.equal(first.dialog.open, true);
  assert.equal(first.launcher.getAttribute("aria-expanded"), "true");
  assert.equal(click(first.close), false);
  assert.equal(first.dialog.open, false);
  assert.equal(first.launcher.getAttribute("aria-expanded"), "false");
});

test("a theme block inserted after script load can still open", () => {
  const { makeBlock, click } = load(false);
  const current = makeBlock();
  assert.equal(click(current.launcher), true);
  assert.equal(current.dialog.open, true);
});

test("after a theme redraw the click opens only the replacement block", () => {
  const { first, makeBlock, click } = load(true);
  const replacement = makeBlock();
  assert.equal(click(replacement.launcher), true);
  assert.equal(replacement.dialog.open, true);
  assert.equal(first.dialog.open, false);
});

test("a malformed optional portal URL does not block the dialog or replace the rendered link", () => {
  const { makeBlock, click } = load(false);
  const current = makeBlock({ portalUrl: "http://[" });
  assert.equal(click(current.launcher), true);
  assert.equal(current.dialog.open, true);
  assert.equal(current.link.href, fallback);
});

test("modified clicks keep native link navigation", () => {
  const { first, click } = load(true);
  for (const key of ["ctrlKey", "metaKey", "shiftKey", "altKey"]) {
    assert.equal(click(first.launcher, { [key]: true }), false);
    assert.equal(first.dialog.open, false);
  }
});

test("without modal support the launcher leaves the fallback link actionable", () => {
  const { makeBlock, click } = load(false);
  const current = makeBlock({ supportsDialog: false });
  assert.equal(click(current.launcher), false);
  assert.equal(current.dialog.open, false);
  assert.equal(current.launcher.getAttribute("href"), fallback);
});

test("the existing dialog offers store review without starting intake or forwarding hints", () => {
  assert.equal(block.match(/Offer store review before checking orders/g)?.length, 2);
  const dialog = block.match(/<dialog\b[\s\S]*?<\/dialog>/)?.[0];
  assert.ok(dialog);
  assert.match(dialog, /<a href="{{ refund_app_origin \| escape }}\/manual-return\/{{ refund_merchant }}" rel="noreferrer">\s*{{ 'refund_site_tools.manual_review' \| t }}/);
  const { first, click } = load(true);
  click(first.launcher);
  assert.equal(first.dialog.open, true);
  assert.equal(click(first.manual), false);
});

const readiness = (pathPrefix, overrides = {}) => Response.json({
  kind: "gooper_storefront_readiness",
  connected: true,
  merchant: { shop: "review.myshopify.com" },
  pathPrefix,
  status: "preflight_passed",
  returnPolicyUrl: "https://review.example/policies/refund-policy",
  ...overrides,
});
const draft = (overrides = {}) => Response.json({
  status: "verification_required",
  continueUrl: "https://gooper.io/returns/review.myshopify.com?continuation=fixture",
  correlationId: "synthetic-draft",
  merchant: { shop: "review.myshopify.com" },
  authenticationRequired: true,
  confirmationRequired: true,
  returnSubmitted: false,
  refundSubmitted: false,
  ...overrides,
});

for (const setting of [undefined, "/tools/store-returns"]) {
  test(`WebMCP uses only the verified same-origin proxy with ${setting ?? "an old embed"}`, async () => {
    const prefix = setting ?? "/apps/refund";
    const requests = [];
    const { first, tools, click } = load(true, {
      blockOptions: { proxyPrefix: setting },
      shopOrigin: "https://review.example/",
      fetchImpl: (url, init) => {
        requests.push({ url, init });
        return url.pathname.endsWith("/readiness.json") ? readiness(prefix) : draft();
      },
    });
    await Promise.resolve();
    click(first.launcher);
    click(first.manual);
    assert.equal(requests.length, 0, "plain human links never fetch via the app");
    const options = await tools.get("get_store_return_options").execute();
    assert.equal(options.readiness.status, "preflight_passed");
    assert.equal(options.readiness.returnPolicyUrl, "https://review.example/policies/refund-policy");
    const args = { itemName: "Synthetic item", orderName: "#1001" };
    const result = await tools.get("start_return").execute(args);
    assert.equal(result.status, "verification_required");
    assert.equal(result.returnSubmitted, false);
    assert.equal(result.refundSubmitted, false);
    assert.equal(first.link.href, result.continueUrl);
    assert.equal(first.root.dataset.intakeMcpUrl, `https://review.example${prefix}/mcp`);
    await tools.get("start_return").execute(args);
    assert.deepEqual(requests.map(({ url }) => url.href), [
      `https://review.example${prefix}/readiness.json`,
      `https://review.example${prefix}/readiness.json?check=connection`,
      `https://review.example${prefix}/start-return`,
      `https://review.example${prefix}/readiness.json?check=connection`,
      `https://review.example${prefix}/start-return`,
    ]);
    for (const { init } of requests) {
      assert.equal(init.mode, "same-origin");
      assert.equal(init.redirect, "error");
    }
    const firstBody = JSON.parse(requests[2].init.body);
    assert.deepEqual(Object.keys(firstBody).sort(), ["idempotencyKey", "itemName", "orderName"]);
    assert.deepEqual({ itemName: firstBody.itemName, orderName: firstBody.orderName }, args);
    assert.equal(firstBody.idempotencyKey, JSON.parse(requests[4].init.body).idempotencyKey);
  });
}

test("invalid proxy settings never fetch and the visible human flow still works", async () => {
  for (const proxyPrefix of ["//another.example/apps/gooper", "https://gooper.io/apps/refund",
    "/apps/refund?x=y", "/apps/../returns", "/apps/%72efund", "/apps/refund\\other", "/unknown/refund"]) {
    let count = 0;
    const { first, tools } = load(true, {
      blockOptions: { proxyPrefix },
      fetchImpl: () => { count++; throw new Error("unexpected fetch"); },
    });
    await Promise.resolve();
    assert.equal((await tools.get("get_store_return_options").execute()).readiness.status, "unavailable");
    const result = await tools.get("start_return").execute({ orderName: "#1001" });
    assert.match(result.recovery, /visible return link or contact the merchant/);
    assert.equal(result.isError, true);
    assert.equal(first.dialog.open, true);
    assert.equal(first.link.href, fallback);
    assert.equal(first.launcher.getAttribute("href"), fallback);
    assert.equal(first.root.dataset.intakeMcpUrl, undefined);
    assert.equal(count, 0);
  }
});

test("wrong app, shop, stale install or proxy redirect never receive order hints", async () => {
  for (const invalid of [
    () => readiness("/apps/other"),
    () => readiness("/apps/refund", { merchant: { shop: "other.myshopify.com" } }),
    () => Response.json({ connected: false }, { status: 404 }),
    () => new Response("<html>Wrong app</html>", { headers: { "Content-Type": "text/html" } }),
    () => { throw new TypeError("redirect not followed"); },
  ]) {
    const requests = [];
    const { first, tools } = load(true, {
      fetchImpl: (url, init) => { requests.push({ url, init }); return invalid(); },
    });
    await Promise.resolve();
    const result = await tools.get("start_return").execute({ itemName: "Private hint" });
    assert.equal(result.isError, true);
    assert.equal(first.link.href, fallback);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url.pathname, "/apps/refund/readiness.json");
    assert.equal(requests[0].init.redirect, "error");
    assert.equal(requests[0].init.body, undefined);
  }
});

test("a bad continuation never replaces the visible return link or claims a refund", async () => {
  for (const bad of [
    { continueUrl: "https://other.example/returns/review.myshopify.com" },
    { continueUrl: "https://gooper.io/returns/other.myshopify.com" },
    { refundSubmitted: true },
  ]) {
    const { first, tools } = load(true, {
      fetchImpl: (url) => url.pathname.endsWith("/readiness.json")
        ? readiness("/apps/refund") : draft(bad),
    });
    await Promise.resolve();
    const result = await tools.get("start_return").execute({ orderName: "#1001" });
    assert.equal(result.isError, true);
    assert.equal(result.continueUrl, undefined);
    assert.equal(first.link.href, fallback);
  }
});

test("falling back after an older embed started a draft clears prior hints", async () => {
  let installed = true;
  const { first, tools } = load(true, {
    blockOptions: { portalUrl: null },
    fetchImpl: (url) => {
      if (url.pathname.endsWith("/readiness.json"))
        return installed ? readiness("/apps/refund") : Response.json({}, { status: 404 });
      return draft();
    },
  });
  await Promise.resolve();
  const start = tools.get("start_return");
  assert.equal((await start.execute({ itemName: "First item" })).status, "verification_required");
  assert.match(first.link.href, /continuation=/);
  assert.match(first.status.textContent, /First item/);
  installed = false;
  assert.equal((await start.execute({ itemName: "Second item" })).isError, true);
  assert.equal(first.link.href, fallback);
  assert.equal(first.status.textContent, "Sign in to securely find your orders.");
});

test("the merchant profile starts a merchant-bound draft on the hosted site", async()=>{
  const shop="review.myshopify.com";
  const {tools}=load(true,{blockOptions:{hostedIntake:"true"},shopOrigin:"https://gooper.io/stores/"+shop,
    fetchImpl:(url,init)=>{
      assert.equal(url.origin,"https://gooper.io");
      if(url.pathname==="/api/merchants"){
        assert.equal(url.searchParams.get("query"),shop);
        return Response.json({status:"matched",merchants:[{shop}]});
      }
      assert.equal(url.pathname,"/api/return-intake");
      assert.equal(JSON.parse(init.body).merchant,shop);
      return draft();
    }});
  await Promise.resolve();
  const result=await tools.get("start_return").execute({itemName:"Sample"});
  assert.equal(result.status,"verification_required");
  assert.equal(result.refundSubmitted,false);
});
