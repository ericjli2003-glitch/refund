import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import prisma from "../app/db.server";
import { postageAction, postagePage } from "../app/services/postage.server";
import {
  addReturnTracking,
  returnShippingFor,
} from "../app/services/return-shipping.server";
import type { AdminGraphql } from "../app/services/shopify-admin.server";

const db = new URL(process.env.DATABASE_URL || "");
assert.ok(
  ["localhost", "127.0.0.1"].includes(db.hostname) &&
    db.pathname === "/refund_ci",
);
const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};
const destination = {
  name: "Returns",
  street1: "20 Test Street",
  city: "Sample",
  state: "NY",
  zip: "10001",
  country: "US",
  phone: "+12125550123",
};
const connect = {
  ...destination,
  intent: "connect",
  apiKey: "fake-key-123456789012345",
};
const quote = {
  ...destination,
  intent: "quote",
  name: "Customer",
  street1: "30 Example Blvd",
  length: "10",
  width: "8",
  height: "2",
  weight: "11",
  ordinary: "yes",
};

test("postage from approval through delivery using simulated providers", async (t) => {
  const shop = "postage-" + randomUUID() + ".myshopify.com";
  const customer = { shop, customerSubjectHash: "synthetic" };
  const original = process.env.GOOPER_LIVE_POSTAGE;
  delete process.env.GOOPER_LIVE_POSTAGE;
  await prisma.storePolicy.create({ data: { shop } });
  t.after(async () => {
    if (original === undefined) delete process.env.GOOPER_LIVE_POSTAGE;
    else process.env.GOOPER_LIVE_POSTAGE = original;
    await prisma.agentReturn.deleteMany({ where: { shop } });
    await prisma.storePolicy.deleteMany({ where: { shop } });
    assert.equal(await prisma.postageAccount.count({ where: { shop } }), 0);
  });
  const create = async () =>
    prisma.agentReturn.create({
      data: {
        ...customer,
        orderId: "gid://shopify/Order/1",
        returnId: "gid://shopify/Return/1",
        status: "AWAITING_ITEM",
        idempotencyKey: randomUUID(),
        requestedLineItems: [],
      },
    });
  const row = await create();
  let state = "REQUESTED",
    mode = "test",
    rate = "6.30",
    purchases = 0,
    notifications = 0,
    loseBuy = false,
    loseSend = false;
  let attached = false;
  const pdf =
    "https://easypost-files.s3.us-west-2.amazonaws.com/files/postage_label/label.pdf";
  const shopifyPdf = "https://cdn.shopify.com/label.pdf";
  const tracking = "987654321";
  const admin: AdminGraphql = {
    graphql: async (query, opts) => {
      if (query.includes("AttachPostage")) {
        assert.match(query, /notifyCustomer:\s*true/);
        assert.deepEqual(opts?.variables, {
          id: "rfo",
          label: { fileUrl: pdf },
          tracking: { number: tracking },
        });
        notifications++;
        attached = true;
        if (loseSend) throw new Error("connection lost");
        return Response.json({
          data: {
            reverseDeliveryCreateWithShipping: {
              reverseDelivery: { id: "del" },
              userErrors: [],
            },
          },
        });
      }
      assert.match(query, /ReturnShipping/);
      return Response.json({
        data: {
          return: {
            status: state,
            reverseFulfillmentOrders: {
              nodes: [
                {
                  id: "rfo",
                  reverseDeliveries: {
                    nodes: attached
                      ? [
                          {
                            id: "del",
                            deliverable: {
                              label: { publicFileUrl: shopifyPdf },
                              tracking: { number: tracking },
                            },
                          },
                        ]
                      : [],
                  },
                },
              ],
            },
          },
        },
      });
    },
  };
  const bought = new Set<string>();
  const send: typeof fetch = async (url, opts) => {
    const body = opts?.body ? JSON.parse(String(opts.body)) : null;
    const id = body?.shipment
      ? "shp_" + randomUUID().replaceAll("-", "")
      : String(url).split("/shipments/")[1].split("/")[0];
    const service = {
      id: "rate_a",
      rate,
      carrier: "USPS",
      service: "GroundAdvantage",
      currency: "USD",
    };
    if (String(url).endsWith("/buy")) {
      purchases++;
      assert.deepEqual(body, { rate: { id: "rate_a" } });
      bought.add(id);
      if (loseBuy) throw new Error("connection lost");
    }
    return Response.json({
      id,
      mode,
      rates: [service],
      ...(bought.has(id)
        ? {
            selected_rate: service,
            tracking_code: tracking,
            postage_label: { label_url: pdf },
          }
        : {}),
    });
  };
  const act = (f: Record<string, string>, id = row.id, store = shop) =>
    postageAction({ admin, shop: store }, id, form(f), send);
  const buy = async (id = row.id) => {
    const r = await act(quote, id);
    assert.ok(r.quote, r.error);
    return { intent: "buy", confirm: "yes", token: r.quote.rates[0].token };
  };
  await t.test(
    "keys are encrypted, excluded from page data and scoped to store",
    async () => {
      assert.ok((await act(connect)).notice);
      assert.ok(
        !JSON.stringify(await postagePage(shop, row.id)).includes(
          connect.apiKey,
        ),
      );
      const a = await prisma.postageAccount.findUniqueOrThrow({
        where: { shop },
      });
      assert.ok(!a.credentials.includes(connect.apiKey));
      assert.equal(
        (await postagePage("other.myshopify.com", row.id)).order,
        null,
      );
      assert.ok((await act(quote, row.id, "other.myshopify.com")).error);
    },
  );
  await t.test("requires approval and refuses existing labels", async () => {
    assert.ok((await act(quote)).error);
    state = "OPEN";
    attached = true;
    assert.ok((await act(quote)).error);
    attached = false;
  });
  await t.test(
    "test PDF never triggers notification or blocks real postage",
    async () => {
      const preview = await act(await buy());
      assert.equal(preview.label?.test, true);
      assert.equal(preview.label.url, pdf);
      assert.equal(notifications, 0);
      assert.equal(
        await prisma.returnPostage.count({ where: { returnKey: row.id } }),
        0,
      );
    },
  );
  await t.test(
    "live gate, amount changes, return substitution, missing confirmation and key rotation block purchases",
    async () => {
      mode = "production";
      const b = await buy();
      assert.match((await act(b)).error || "", /disabled/);
      process.env.GOOPER_LIVE_POSTAGE = "true";
      assert.ok((await act({ ...b, confirm: "no" })).error);
      assert.ok((await act(b, (await create()).id)).error);
      rate = "8.51";
      assert.ok((await act(b)).error);
      rate = "6.30";
      await act(connect);
      assert.ok((await act(b)).error);
      assert.equal(purchases, 1);
    },
  );
  await t.test(
    "a concurrent double click and lost payment reply require reconciliation, never repurchase",
    async () => {
      const a = await buy(),
        b = await buy();
      loseBuy = true;
      await Promise.all([act(a), act(b)]);
      assert.equal(purchases, 2);
      assert.equal((await postagePage(shop, row.id)).order?.state, "BUYING");
      assert.ok((await act(a)).error);
      assert.equal(purchases, 2);
      assert.equal((await act({ intent: "review" })).label?.url, pdf);
      assert.equal((await postagePage(shop, row.id)).order?.state, "PURCHASED");
      await assert.rejects(
        addReturnTracking(
          customer,
          { agentReturnId: row.id, trackingNumber: "MYTRACK" },
          admin,
        ),
      );
    },
  );
  await t.test(
    "check the existing Shopify label after a lost reply, with no second notification",
    async () => {
      const shipment = (await postagePage(shop, row.id)).order!.shipment!;
      const request = { intent: "send", reviewed: "yes", shipment };
      assert.ok((await act({ ...request, reviewed: "no" })).error);
      loseSend = true;
      await Promise.all([act(request), act(request)]);
      assert.equal(notifications, 1);
      assert.equal((await postagePage(shop, row.id)).order?.state, "SENDING");
      assert.ok((await act({ intent: "review" })).notice);
      assert.equal((await postagePage(shop, row.id)).order?.state, "SENT");
      assert.equal(notifications, 1);
      const items = await returnShippingFor(customer, admin);
      assert.equal(
        items.find((i) => i.agentReturnId === row.id)?.labelUrl,
        shopifyPdf,
      );
      assert.deepEqual(
        await returnShippingFor(
          { ...customer, customerSubjectHash: "different" },
          admin,
        ),
        [],
      );
    },
  );
  await t.test(
    "normal delivery attaches once and deletion removes its shipment reference",
    async () => {
      loseSend = false;
      loseBuy = false;
      attached = false;
      const next = await create();
      const label = (await act(await buy(next.id), next.id)).label!;
      assert.ok(label && !label.test);
      assert.ok(
        (
          await act(
            { intent: "send", reviewed: "yes", shipment: label.shipment },
            next.id,
          )
        ).notice,
      );
      assert.equal(notifications, 2);
      await prisma.agentReturn.delete({ where: { id: next.id } });
      assert.equal(
        await prisma.returnPostage.count({ where: { returnKey: next.id } }),
        0,
      );
    },
  );
});
