import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createStaticHandler,
  createStaticRouter,
  StaticRouterProvider,
} from "react-router";
import prisma from "./db.server";
import CustomerReturns, { loader as portal } from "./routes/returns.$shop";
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
    { path: "/returns/:shop", Component: CustomerReturns, loader: portal },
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

test("shopper can leave for store review before login with no hints or tools carried over", async (t) => {
  const verify = fixture(t, "https://sample.test/policies/returns");
  const html = await render(
    `/returns/${shop}?orderName=private-order&itemName=private-item`,
  );
  const link = html.match(/href="(\/manual-return\/[^"]+)" rel="noreferrer"/);
  assert.ok(link);
  assert.equal(link[1], `/manual-return/${shop}`);
  assert.match(
    html,
    /Ask the store directly instead of using automated review/,
  );
  assert.ok(
    html.indexOf(link[0]) < html.indexOf("Continue to verify my purchase"),
  );
  assert.match(html, /href="\/customer\/login\?shop=/);
  const page = await render(
    `${link[1]}?continuation=ignored&contact=https://other.test&orderName=private-order`,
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
