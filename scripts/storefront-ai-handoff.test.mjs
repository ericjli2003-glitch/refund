import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { readStorefrontAiHandoff } from "../app/services/storefront-ai-handoff.ts";

const file = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
const block = file("extensions/refund-site-tools/blocks/refund-site-tools.liquid");
const route = file("app/routes/connect._index.tsx");

test("storefront keeps the ordinary return link and renders both optional assistant choices", () => {
  assert.match(block, /class="refund-site-tools__account-link" href="{{ refund_start_url \| escape }}"/);
  assert.match(block, /assign refund_connect_url = refund_app_origin \| append: '\/connect\?merchant=' \| append: refund_merchant/);
  assert.match(block, /refund_connect_url \| append: '&assistant=chatgpt' \| escape/);
  assert.match(block, /refund_connect_url \| append: '&assistant=other' \| escape/);
  assert.match(route, /readStorefrontAiHandoff\(new URL\(request.url\).searchParams\)/);
  assert.match(route, /href=\{handoff.chatUrl\} target="_blank" rel="noopener noreferrer"/);
});

test("merchants must opt in to showing assistant links, separately from the standard return launcher", () => {
  const schema = JSON.parse(block.match(/{% schema %}([\s\S]*?){% endschema %}/)[1]);
  const settings = Object.fromEntries(schema.settings.map((setting) => [setting.id, setting]));
  assert.equal(settings.show_launcher.default, true);
  assert.equal(settings.show_assistant_handoff.type, "checkbox");
  assert.equal(settings.show_assistant_handoff.default, false);
  const optionalSection = block.match(/{% if block.settings.show_assistant_handoff %}([\s\S]*?){% endif %}/)[1];
  assert.match(optionalSection, /assistant=chatgpt/);
  assert.match(optionalSection, /assistant=other/);
  assert.doesNotMatch(optionalSection, /class="refund-site-tools__account-link"/);
});

test("the ChatGPT setup explains plan limits, with browser returns before provider launch", () => {
  assert.match(route, /Business, Enterprise, or Edu workspace/);
  assert.match(route, /ChatGPT Pro’s custom connections can read/);
  assert.ok(route.indexOf('href={handoff.portalUrl}') < route.indexOf('href={handoff.chatUrl}'));
});

for (const [assistant, chatUrl] of [["chatgpt", "https://chatgpt.com/"], ["other", "https://claude.ai/new"]]) {
  test(`${assistant}: only generic intent and public shop survive, with ordinary portal fallback`, () => {
    const handoff = readStorefrontAiHandoff(new URLSearchParams({
      merchant: "Review-Store.myshopify.com",
      assistant,
      itemName: "private-snowboard",
      email: "private@example.com",
      orderName: "#1019",
      token: "private-token",
      redirect: "https://example.com",
      continueUrl: "https://gooper.io/returns/private",
    }));
    assert.deepEqual(handoff, {
      assistant,
      chatUrl,
      prompt: "Use Gooper.io to help me start a return for a purchase from review-store.myshopify.com. Show my options before submitting anything.",
      portalUrl: "/start-return?merchant=review-store.myshopify.com",
    });
  });
}

test("plain connect, invalid store values and unknown providers do not activate the handoff", () => {
  assert.equal(readStorefrontAiHandoff(new URLSearchParams()), null);
  for (const merchant of ["https://review.myshopify.com", "review.myshopify.com@evil.test", "review.myshopify.com\n", "review.myshopify.com/orders", "review.myshopify.com.evil.test"]) {
    assert.equal(readStorefrontAiHandoff(new URLSearchParams({ merchant, assistant: "chatgpt" })), null);
  }
  assert.equal(readStorefrontAiHandoff(new URLSearchParams({ merchant: "review.myshopify.com", assistant: "//evil.test" })), null);
});
