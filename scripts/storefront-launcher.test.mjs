import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createContext, runInContext } from "node:vm";

const asset = readFileSync(new URL("../extensions/refund-site-tools/assets/refund-site-tools.js", import.meta.url), "utf8");
const block = readFileSync(new URL("../extensions/refund-site-tools/blocks/refund-site-tools.liquid", import.meta.url), "utf8");
const fallback = "https://gooper.io/start-return?merchant=review.myshopify.com";

function load(initialRoot) {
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
  }

  function makeBlock({ portalUrl = fallback, supportsDialog = true } = {}) {
    const root = new Element("[data-refund-site-tools]");
    const launcher = new Element("[data-refund-launcher]", root);
    const dialog = new Element("[data-refund-dialog]", root);
    const close = new Element("[data-refund-close]", dialog);
    const link = new Element(".refund-site-tools__account-link", dialog);
    const manual = new Element("a", dialog);
    dialog.open = false;
    if (supportsDialog) dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => {
      dialog.open = false;
      listeners.get("close")?.({ target: dialog });
    };
    link.href = fallback;
    link.setAttribute("href", fallback);
    launcher.setAttribute("href", fallback);
    launcher.setAttribute("aria-expanded", "false");
    root.dataset = { portalUrl };
    const elements = [launcher, dialog, close, link];
    root.querySelector = (selector) => elements.find((element) => element.matches(selector)) ?? null;
    return { root, launcher, dialog, close, link, manual };
  }

  const first = initialRoot ? makeBlock() : undefined;
  const window = { location: new URL("https://review.myshopify.com/") };
  window.top = window;
  runInContext(asset, createContext({
    Element,
    URL,
    window,
    document: {
      querySelectorAll: () => first ? [first.root] : [],
      addEventListener: (type, listener) => listeners.set(type, listener),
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
  return { first, makeBlock, click };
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
