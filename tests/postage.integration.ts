import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import prisma from "../app/db.server";
import {
  configurePostage,
  postageRevision,
  postagePage,
  processPostage,
  assistantShipping,
} from "../app/services/postage.server";
import {
  returnShippingFor,
  addReturnTracking,
} from "../app/services/return-shipping.server";
import type { AdminGraphql } from "../app/services/shopify-admin.server";
const db = new URL(process.env.DATABASE_URL || "");
assert.ok(
  ["localhost", "127.0.0.1"].includes(db.hostname) &&
    db.pathname === "/refund_ci",
);
const plan = {
  name: "Labels",
  test: false,
  freeDevelopmentTest: false,
  trialDays: 0,
  currentPeriodEnd: null,
};
function consent() {
  const f = new FormData();
  for (const [k, v] of Object.entries({
    intent: "enable",
    name: "Returns",
    street1: "20 Test Street",
    city: "Sample",
    state: "NY",
    zip: "10001",
    country: "US",
    phone: "+12125550123",
    apiKey: "fake-key-123456789012345",
    origins: "US,CA",
    services: "USPS:GroundAdvantage,UPS:Ground",
    currency: "USD",
    limit: "10",
    length: "10",
    width: "6",
    height: "2",
    maxItems: "3",
    tare: "2",
    maxWeight: "45",
    authorize: "yes",
    certify: "yes",
    signer: "Sample Signer",
  }))
    f.set(k, v);
  return f;
}

test("confirmed assistant return automatically buys and sends postage without merchant action", async (t) => {
  const shop = "postage-" + randomUUID() + ".myshopify.com";
  const customer = { shop, customerSubjectHash: "synthetic" };
  const original = { ...process.env };
  process.env.GOOPER_POSTAGE_PLANS = plan.name;
  delete process.env.GOOPER_LIVE_POSTAGE;
  await prisma.storePolicy.create({ data: { shop } });
  t.after(async () => {
    for (const name of ["GOOPER_LIVE_POSTAGE", "GOOPER_POSTAGE_PLANS"]) {
      if (original[name] === undefined) delete process.env[name];
      else process.env[name] = original[name];
    }
    await prisma.agentReturn.deleteMany({ where: { shop } });
    await prisma.storePolicy.deleteMany({ where: { shop } });
    assert.equal(await prisma.postageAccount.count({ where: { shop } }), 0);
  });
  await t.test(
    "paid entitlement, opt-in and cross-border authority are required",
    async () => {
      assert.ok((await configurePostage(shop, null, consent())).error);
      assert.ok(
        (await configurePostage(shop, { ...plan, test: true }, consent()))
          .error,
      );
      const f = consent();
      f.delete("certify");
      assert.ok((await configurePostage(shop, plan, f)).error);
      assert.ok((await configurePostage(shop, plan, consent())).notice);
      assert.equal(await postageRevision(shop), undefined);
      process.env.GOOPER_LIVE_POSTAGE = "true";
      assert.ok(await postageRevision(shop));
      assert.ok(
        !JSON.stringify(await postagePage(shop, plan)).includes("fake-key"),
      );
      assert.ok(
        !(
          await prisma.postageAccount.findUniqueOrThrow({ where: { shop } })
        ).credentials.includes("fake-key"),
      );
    },
  );
  const create = async (status = "AWAITING_ITEM") =>
    prisma.agentReturn.create({
      data: {
        ...customer,
        orderId: "gid://shopify/Order/1",
        returnId: "gid://shopify/Return/1",
        status,
        idempotencyKey: randomUUID(),
        requestedLineItems: [
          { lineItemId: "gid://shopify/LineItem/1", quantity: 2 },
        ],
        postageJob: { create: { revision: (await postageRevision(shop))! } },
      },
    });
  let mode = "production",
    rate = "6.30",
    purchases = 0,
    notifications = 0,
    loseBuy = false,
    loseSend = false,
    subscribed = true,
    origin = "US",
    grams = 200,
    attached = false,
    quotes = 0;
  const pdf =
    "https://easypost-files.s3.us-west-2.amazonaws.com/files/postage_label/label.pdf";
  const shopifyPdf = "https://cdn.shopify.com/label.pdf";
  const tracking = "987654321";
  const admin: AdminGraphql = {
    graphql: async (query, opts) => {
      if (query.includes("AppPlan"))
        return Response.json({
          data: {
            shop: { plan: { partnerDevelopment: false } },
            currentAppInstallation: {
              app: { handle: "gooper" },
              activeSubscriptions: subscribed
                ? [{ ...plan, status: "ACTIVE", lineItems: [] }]
                : [],
            },
          },
        });
      if (query.includes("PostageParcel"))
        return Response.json({
          data: {
            order: {
              id: "gid://shopify/Order/1",
              shippingAddress: {
                name: "Shopper",
                address1: "10 Original Street",
                city: "Sample",
                provinceCode: "NY",
                zip: "10002",
                countryCodeV2: origin,
                phone: "+12125550111",
              },
            },
            nodes: [
              {
                id: "gid://shopify/LineItem/1",
                title: "Cotton tee",
                requiresShipping: true,
                discountedUnitPriceAfterAllDiscountsSet: {
                  shopMoney: { amount: "12.30", currencyCode: "USD" },
                },
                variant: {
                  inventoryItem: {
                    countryCodeOfOrigin: "IT",
                    harmonizedSystemCode: "610910",
                    measurement: { weight: { unit: "GRAMS", value: grams } },
                  },
                },
              },
            ],
          },
        });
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
            status: "OPEN",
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
    if (body?.shipment) {
      quotes++;
      assert.equal(body.shipment.from_address.street1, "10 Original Street");
      assert.equal(body.shipment.to_address.street1, "20 Test Street");
      assert.equal(body.shipment.parcel.weight, 16.11);
      if (origin === "CA") {
        const info = body.shipment.customs_info;
        assert.equal(info.contents_type, "returned_goods");
        assert.equal(info.customs_items[0].value, 24.6);
        assert.equal(info.customs_items[0].quantity, 2);
      } else assert.equal(body.shipment.customs_info, undefined);
    }
    if (String(url).endsWith("/buy")) {
      assert.deepEqual(body, { rate: { id: "rate_a" } });
      purchases++;
      bought.add(id);
      if (loseBuy) throw new Error("connection lost");
    }
    return Response.json({
      id,
      mode,
      rates: [
        { ...service, id: "rate_wrong", currency: "CAD", rate: "1.00" },
        { ...service, id: "rate_excluded", carrier: "Other", rate: "2.00" },
        { ...service, id: "rate_high", rate: "12.00" },
        service,
      ],
      ...(bought.has(id)
        ? {
            selected_rate: service,
            tracking_code: tracking,
            postage_label: { label_url: pdf },
          }
        : {}),
    });
  };
  const run = (id: string) =>
    processPostage(id, { admin: async () => admin, send });
  const job = (returnKey: string) =>
    prisma.postageJob.findUniqueOrThrow({ where: { returnKey } });
  const retry = async (returnKey: string) => {
    await prisma.postageJob.update({
      where: { returnKey },
      data: { nextAttempt: new Date(0) },
    });
    await run(returnKey);
  };
  await t.test(
    "an unapproved, test, previously shipped, overweight, over-budget or lapsed return cannot spend",
    async () => {
      const requested = await create("RETURN_REQUESTED");
      await run(requested.id);
      assert.equal(quotes, 0);
      await prisma.agentReturn.delete({ where: { id: requested.id } });
      mode = "test";
      await run((await create()).id);
      mode = "production";
      subscribed = false;
      await run((await create()).id);
      subscribed = true;
      attached = true;
      await run((await create()).id);
      attached = false;
      grams = 900;
      await run((await create()).id);
      grams = 200;
      rate = "11";
      const capped = await create();
      await run(capped.id);
      rate = "6.30";
      assert.equal((await job(capped.id)).status, "UNAVAILABLE");
      assert.equal(quotes, 2);
      assert.equal(purchases, 0);
    },
  );
  await t.test(
    "configuration changes invalidate queued authority",
    async () => {
      const row = await create();
      await configurePostage(shop, plan, consent());
      await run(row.id);
      assert.equal((await job(row.id)).status, "UNAVAILABLE");
      assert.equal(purchases, 0);
    },
  );
  await t.test(
    "lost purchase and notification replies reconcile by reading the same shipment",
    async () => {
      const row = await create();
      assert.equal(
        (
          await assistantShipping(
            shop,
            row.idempotencyKey,
            customer.customerSubjectHash,
          )
        )[0].status,
        "QUEUED",
      );
      assert.deepEqual(
        await assistantShipping(shop, row.idempotencyKey, "other"),
        [],
      );
      await assert.rejects(
        addReturnTracking(
          customer,
          { agentReturnId: row.id, trackingNumber: "ABC123" },
          admin,
        ),
      );
      loseBuy = true;
      await Promise.all([run(row.id), run(row.id)]);
      assert.equal(purchases, 1);
      assert.equal(notifications, 0);
      loseBuy = false;
      loseSend = true;
      await retry(row.id);
      assert.equal(purchases, 1);
      assert.equal(notifications, 1);
      loseSend = false;
      await retry(row.id);
      assert.equal((await job(row.id)).status, "SENT");
      await run(row.id);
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
    "cross-border automatic shipment uses the confirmed quantities and catalog",
    async () => {
      origin = "CA";
      attached = false;
      const row = await create("REFUND_SUBMITTED");
      const reply = await assistantShipping(
        shop,
        row.idempotencyKey,
        customer.customerSubjectHash,
        true,
        { admin: async () => admin, send },
      );
      assert.deepEqual(reply, [
        {
          orderId: row.orderId,
          status: "SENT",
          labelUrl: shopifyPdf,
          trackingNumber: tracking,
        },
      ]);
      assert.equal((await job(row.id)).status, "SENT");
      assert.equal(purchases, 2);
      assert.equal(notifications, 2);
      await prisma.agentReturn.delete({ where: { id: row.id } });
      assert.equal(
        await prisma.returnPostage.count({ where: { returnKey: row.id } }),
        0,
      );
      assert.equal(
        await prisma.postageJob.count({ where: { returnKey: row.id } }),
        0,
      );
    },
  );
});
