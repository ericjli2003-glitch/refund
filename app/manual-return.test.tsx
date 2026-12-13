import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { withHttpsAppOrigin } from "./test-https-origin";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createStaticHandler,
  createStaticRouter,
  StaticRouterProvider,
} from "react-router";
import prisma from "./db.server";
import { manualReviewHandoff } from "./services/merchant-lookup.server";
import ManualReturn, { loader as manual } from "./routes/manual-return.$shop";

const shop = "sample.myshopify.com";

function fixture(t: TestContext, returnPolicyUrl: string | null = null) {
  function stub(target: object, method: string, value: unknown) {
    const original = Reflect.get(target, method);
    const mock = t.mock.fn(async () => value);
    Reflect.set(target, method, mock);
    t.after(() => {
      Reflect.set(target, method, original);
    });
    return mock;
  }
  stub(prisma.session, "findFirst", { id: "installed" });
  stub(prisma.session, "findMany", [{ shop }]);
  stub(prisma.merchantDirectory, "findMany", [
    { shop, name: "Sample", primaryDomain: "sample.test" },
  ]);
  stub(prisma.storePolicy, "findUnique", { returnPolicyUrl });
  stub(prisma.merchantDirectory, "findUnique", {
    primaryDomain: "sample.test",
  });
  const session = stub(prisma.customerReturnSession, "findUnique", null);
  const draft = stub(prisma.returnDraft, "upsert", null);
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected outbound request");
  });
  return () => {
    for (const spy of [session, draft, fetch])
      assert.equal(spy.mock.callCount(), 0);
  };
}

async function render(path: string, cookie?: string) {
  const handler = createStaticHandler([
    { path: "/manual-return/:shop", Component: ManualReturn, loader: manual },
  ]);
  const context = await handler.query(
    new Request(`https://example.test${path}`, {
      headers: cookie ? { cookie } : {},
    }),
  );
  assert.ok(!(context instanceof Response));
  assert.equal(context.statusCode, 200);
  assert.equal(context.errors, null);
  const router = createStaticRouter(handler.dataRoutes, context);
  return renderToStaticMarkup(
    <StaticRouterProvider router={router} context={context} hydrate={false} />,
  );
}

test("MCP manual review opens store instructions without login, orders or a submission form", async (t) => {
  const verify = fixture(t, "https://sample.test/policies/returns");
  const handoff = await withHttpsAppOrigin(() => manualReviewHandoff(shop));
  assert.ok(handoff.manualReviewUrl);
  const link = new URL(handoff.manualReviewUrl);
  assert.equal(link.origin, "https://refund.test");
  assert.equal(link.pathname, `/manual-return/${shop}`);
  assert.equal(link.search, "");
  assert.equal(handoff.submissionAvailable, false);
  const page = await render(
    `${link.pathname}?continuation=ignored&contact=https://other.test&orderName=private-order`,
    `__Host-refund_customer=${"a".repeat(43)}`,
  );
  assert.match(page, /support contact in your order confirmation/);
  assert.match(
    page,
    /href="https:\/\/sample.test\/policies\/returns" rel="noreferrer"/,
  );
  assert.doesNotMatch(
    page,
    /private-order|other.test|continuation|\/customer\/login|<form|<button|Get refund quote|Connect ChatGPT/,
  );
  verify();
});

test("merchant review falls back to the installed store, never an off-site policy", async (t) => {
  const verify = fixture(t, "https://other.test/policy");
  const html = await render(`/manual-return/${shop}`);
  assert.match(
    html,
    /href="https:\/\/sample.myshopify.com\/" rel="noreferrer"/,
  );
  assert.doesNotMatch(html, /other.test/);
  verify();
});
