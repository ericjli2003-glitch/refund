import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createStaticHandler,
  createStaticRouter,
  StaticRouterProvider,
} from "react-router";
import RefundDashboard from "./routes/app._index";

async function renderDashboard(appStoreShot = false) {
  // Exercise the actual /app entry with a synthetic loader. No store, login,
  // Admin API, or payment operation is used by this rendering test.
  const handler = createStaticHandler([
    {
      id: "routes/app._index",
      path: "/app",
      Component: RefundDashboard,
      loader: () => ({
        appStoreShot,
        paging:{q:"",page:1}, maxDays:59,
        privacyRequests: [],
        agentReturns: [],
        gooperReturns: [],
        locations: [],
        collections: [],
        discovery: { policy: {} },
        policy: {
          finalSaleCollectionIds: [],
          returnWindowDays: 30,
          currencyCode: "CAD",
        },
      }),
    },
  ]);
  const data = await handler.query(new Request("https://example.test/app"));
  assert.ok(!(data instanceof Response));
  const router = createStaticRouter(handler.dataRoutes, data);
  return renderToStaticMarkup(
    <StaticRouterProvider router={router} context={data} hydrate={false} />,
  );
}

test("installed app dashboard offers the native shopper test in a safe sequence", async () => {
  const html = await renderDashboard();
  const steps = html.match(
    /<ol aria-label="Storefront return test steps">([\s\S]*?)<\/ol>/,
  )?.[1];
  assert.ok(steps, "the installed merchant dashboard must include the guide");
  const items = [...steps.matchAll(/<li>([\s\S]*?)<\/li>/g)].map(
    (match) => match[1],
  );
  assert.equal(items.length, 5);
  assert.match(
    items[0],
    /development store.*Customer accounts.*inbox you control/,
  );
  assert.match(
    items[1],
    /Bogus Gateway.*same email at checkout.*fulfill.*Do not use a real payment/,
  );
  assert.match(
    items[2],
    /unpublished theme.*AI return assistance.*Show the return button.*Do not publish/,
  );
  assert.match(
    items[3],
    /private window.*Start a return.*Continue to my return.*one-time code Shopify sends/,
  );
  assert.match(
    items[4],
    /Get refund quote.*amount, currency, and refund method.*do not select Confirm return and refund/,
  );
  assert.doesNotMatch(steps, /<(a|form|button|input|s-button)\b/);
});

test("test-order directions are not included in the listing screenshot layout", async () => {
  assert.doesNotMatch(
    await renderDashboard(true),
    /Storefront return test steps/,
  );
});
