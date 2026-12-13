import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import prisma from "../app/db.server";
import { customerIdentityHashes } from "../app/services/customer-security.server";
import { emailSubject } from "../app/services/verified-customer-returns.server";

const db = new URL(process.env.DATABASE_URL || "");
assert.ok(
  ["localhost", "127.0.0.1"].includes(db.hostname) && db.pathname === "/refund_ci",
  "Shopify privacy tests require isolated refund_ci",
);
process.env.SHOPIFY_APP_URL = "https://refund.test";
process.env.SHOPIFY_API_KEY = "local-app";
process.env.SHOPIFY_API_SECRET = "synthetic-signing-key";
process.env.REFUND_SECRET = "synthetic-current";
process.env.REFUND_PREVIOUS_SECRETS = "synthetic-old";

// Use the real SDK webhook verifier and Prisma adapter. No live API calls.
const { authenticate } = await import("../app/shopify.server");
const { action: compliance } = await import("../app/routes/webhooks.compliance");
const { action: uninstalled } = await import("../app/routes/webhooks.app.uninstalled");
const { loader: download } = await import("../app/routes/app.privacy.$requestId");
const { loader: dashboard } = await import("../app/routes/app._index");
const prefix = `privacy-${randomUUID()}`;
const a = `${prefix}-a.myshopify.com`;
const b = `${prefix}-b.myshopify.com`;
const shops = [a, b];
const auditIds = [...shops];
const customer = { id: 101, email: `${prefix}@example.test` };
const [current, retired] = customerIdentityHashes("gid://shopify/Customer/101");
const [emailHash] = customerIdentityHashes(emailSubject(customer.email));
const expiresAt = new Date(Date.now() + 3600000);
const requestId = randomUUID();
const ref = (id: string) => `https://refund.test/app/privacy/${id}`;

async function deliver(
  shop: string,
  topic: string,
  id: string = randomUUID(),
  testKey = "synthetic-signing-key",
) {
  const uninstall = topic === "app/uninstalled";
  const path = uninstall ? "/webhooks/app/uninstalled" : "/webhooks/compliance";
  const body = JSON.stringify({
    shop_domain: shop,
    ...(topic.startsWith("customers/") ? { customer } : {}),
  });
  const request = new Request("https://refund.test" + path, {
    method: "POST",
    body,
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Shop-Domain": shop,
      "X-Shopify-Topic": topic,
      "X-Shopify-API-Version": "2026-07",
      "X-Shopify-Webhook-Id": id,
      "X-Shopify-Hmac-Sha256": createHmac("sha256", testKey).update(body).digest("base64"),
    },
  });
  const response = await (uninstall ? uninstalled : compliance)({
    request,
    url: new URL(request.url),
    pattern: path,
    params: {},
    context: {},
  });
  assert.equal(response.status, 200);
}

async function seed(shop: string) {
  await prisma.session.create({
    data: {
      id: `offline_${shop}`,
      shop,
      isOnline: false,
      state: "synthetic",
      accessToken: "unused-fixture",
    },
  });
  await prisma.agentReturn.create({
    data: {
      shop,
      orderId: `order-${shop}`,
      idempotencyKey: randomUUID(),
      requestedLineItems: [{ title: "report-only" }],
      customerSubjectHash: retired,
    },
  });
  await prisma.returnDraft.create({
    data: {
      shop,
      customerSubjectHash: emailHash,
      sealedQuoteToken: "never-in-report",
      expiresAt,
    },
  });
  await prisma.customerReturnSession.create({
    data: {
      id: randomUUID(),
      shop,
      customerSubjectHash: current,
      csrfToken: "fixture",
      expiresAt,
    },
  });
  await prisma.personalDataAccess.create({
    data: {
      id: shop,
      shop,
      actor: "MERCHANT",
      source: "ADMIN",
      action: "READ_ORDER",
      customerSubjectHash: current,
      resource: "sample-order",
      expiresAt,
    },
  });
}

const exportFor = (id: string) =>
  download({
    request: new Request(ref(id)),
    url: new URL(ref(id)),
    pattern: "/app/privacy/:requestId",
    params: { requestId: id },
    context: {},
  });
const where = { shop: { in: shops } };
test.after(async () => {
  await prisma.agentConnection.deleteMany({ where: { browserHash: prefix } });
  await prisma.personalDataAccess.deleteMany({
    where: { OR: [where, { id: { in: auditIds } }] },
  });
  await prisma.privacyRequest.deleteMany({ where });
  await prisma.agentReturn.deleteMany({ where });
  await prisma.returnDraft.deleteMany({ where });
  await prisma.customerReturnSession.deleteMany({ where });
  await prisma.merchantDirectory.deleteMany({ where });
  await prisma.storePolicy.deleteMany({ where });
  await prisma.session.deleteMany({ where });
  await prisma.$disconnect();
});

test("signed Shopify requests, private merchant export and two-shop erasure", async (t) => {
  await seed(a);
  await seed(b);
  await prisma.returnDraft.create({
    data: { shop: a, customerSubjectHash: "different-person", expiresAt },
  });
  for (const sourceShop of [a, b, null]) {
    await prisma.agentConnection.create({
      data: {
        browserHash: prefix,
        scopes: [],
        expiresAt,
        clientId: sourceShop ?? "independent-setup",
        emails: {
          create: {
            sealedEmail: "never-in-report",
            emailHash,
            source: sourceShop ? "CHAT" : "ONBOARDING",
            sourceShop,
          },
        },
      },
    });
  }

  await t.test("deliveries signed by a different test app are rejected", async () => {
    for (const topic of [
      "customers/data_request",
      "customers/redact",
      "shop/redact",
      "app/uninstalled",
    ]) {
      await assert.rejects(
        deliver(a, topic, randomUUID(), "unrelated-test-app"),
        (error: unknown) => error instanceof Response && error.status === 401,
      );
    }
    assert.equal(await prisma.privacyRequest.count({ where }), 0);
    assert.equal(await prisma.session.count({ where }), 2);
  });

  await t.test("request retries produce one shop-specific report", async () => {
    await deliver(a, "customers/data_request", requestId);
    await deliver(a, "customers/data_request", requestId);
    await deliver(b, "customers/data_request");
    assert.equal(await prisma.privacyRequest.count({ where: { shop: a } }), 1);
  });

  // Shopify's merchant sign-in is a separate hosted boundary. Supply only its
  // authenticated shop context here; the real download loader enforces scope.
  let merchant: string | null = null;
  t.mock.method(authenticate, "admin", async () => {
    if (!merchant) throw new Response(null, { status: 401 });
    return {
      session: { shop: merchant },
      admin: {
        graphql: async () =>
          Response.json({
            data: {
              shop: {
                myshopifyDomain: merchant,
                name: prefix,
                currencyCode: "CAD",
                primaryDomain: { host: merchant },
              },
              locations: { nodes: [] },
              currentAppInstallation: { accessScopes: [] },
            },
          }),
      },
    };
  });
  await t.test("sign-in required, wrong merchant gets no report and no export log", async () => {
    await assert.rejects(
      exportFor(requestId),
      (e: unknown) => e instanceof Response && e.status === 401,
    );
    merchant = b;
    await assert.rejects(
      exportFor(requestId),
      (e: unknown) =>
        e instanceof Response &&
        e.status === 404 &&
        !!e.headers.get("Cache-Control")?.includes("no-store"),
    );
    assert.equal(
      await prisma.personalDataAccess.count({
        where: { shop: b, action: "EXPORT_PRIVACY_REQUEST" },
      }),
      0,
    );
  });
  merchant = a;
  await t.test("only the logged, private export includes shop-specific data", async () => {
    const view = await dashboard({
      request: new Request("https://refund.test/app"),
      url: new URL("https://refund.test/app"),
      pattern: "/app",
      params: {},
      context: {},
    });
    assert.deepEqual(Object.keys(view.privacyRequests[0]).sort(), ["createdAt", "id"]);
    assert.doesNotMatch(
      JSON.stringify(view),
      /reportData|report-only|customerSubjectHash|idempotencyKey/,
    );

    // The stored report itself must be scoped. Older saved reports also need
    // the filter on download, even if they predate the fix.
    const original = await prisma.privacyRequest.findUniqueOrThrow({ where: { id: requestId } });
    assert.ok(!JSON.stringify(original.reportData).includes(b));
    assert.ok(!JSON.stringify(original.reportData).includes("independent-setup"));
    const snapshot = JSON.parse(JSON.stringify(original.reportData));
    snapshot.assistantConfirmedEmails.push({
      clientId: b,
      confirmedIn: "chat about another store",
    });
    await prisma.privacyRequest.update({
      where: { id: requestId },
      data: { reportData: snapshot },
    });

    const response = await exportFor(requestId);
    assert.match(response.headers.get("Cache-Control") || "", /no-store/);
    assert.match(response.headers.get("Cache-Control") || "", /private/);
    assert.match(response.headers.get("Content-Disposition") || "", /^attachment;/);
    const report = (await response.json()).customerData;
    assert.equal(report.returns.length, 1);
    assert.equal(report.returns[0].orderId, `order-${a}`);
    assert.equal(report.returnDrafts.length, 1);
    assert.deepEqual(
      report.assistantConfirmedEmails.map((x: { clientId: string }) => x.clientId),
      [a],
    );
    assert.doesNotMatch(
      JSON.stringify(report),
      /never-in-report|different-person|independent-setup|customerSubjectHash/,
    );
    assert.equal(
      await prisma.personalDataAccess.count({
        where: { shop: a, action: "EXPORT_PRIVACY_REQUEST" },
      }),
      1,
    );

    auditIds.push(
      ...(
        await prisma.personalDataAccess.findMany({
          where: { shop: a, action: "EXPORT_PRIVACY_REQUEST" },
          select: { id: true },
        })
      ).map((row) => row.id),
    );
  });
  await t.test(
    "customer redaction spans rotated keys, not the other customer or store",
    async () => {
      await deliver(a, "customers/redact");
      await deliver(a, "customers/redact");
      for (const shop of shops) {
        const expected = shop === a ? 0 : 1;
        assert.equal(await prisma.privacyRequest.count({ where: { shop } }), expected);
        assert.equal(await prisma.agentReturn.count({ where: { shop } }), expected);
        assert.equal(await prisma.customerReturnSession.count({ where: { shop } }), expected);
        assert.equal(
          await prisma.returnDraft.count({
            where: { shop, customerSubjectHash: emailHash },
          }),
          expected,
        );
        assert.equal(
          await prisma.connectionEmail.count({
            where: { sourceShop: shop, emailHash },
          }),
          expected,
        );
        assert.equal(
          await prisma.personalDataAccess.count({
            where: { shop, customerSubjectHash: current },
          }),
          expected,
        );
      }
      assert.equal(
        await prisma.connectionEmail.count({
          where: { sourceShop: null, emailHash },
        }),
        1,
      );
      assert.equal(
        await prisma.returnDraft.count({
          where: { shop: a, customerSubjectHash: "different-person" },
        }),
        1,
      );
      assert.equal(
        await prisma.personalDataAccess.count({
          where: { shop: a, resource: { not: null } },
        }),
        0,
      );
    },
  );
  await t.test("shop erasure and uninstall are repeatable and tenant-scoped", async () => {
    await deliver(a, "shop/redact");
    await deliver(a, "shop/redact");
    assert.equal(await prisma.returnDraft.count({ where: { shop: a } }), 0);
    assert.equal(await prisma.session.count({ where: { shop: b } }), 1);
    assert.equal(await prisma.agentReturn.count({ where: { shop: b } }), 1);

    await deliver(b, "app/uninstalled");
    await deliver(b, "app/uninstalled");
    assert.equal(await prisma.privacyRequest.count({ where }), 0);
    assert.equal(await prisma.agentReturn.count({ where }), 0);
    assert.equal(await prisma.session.count({ where }), 0);
    assert.equal(await prisma.personalDataAccess.count({ where }), 0);
    assert.equal(
      await prisma.personalDataAccess.count({
        where: { id: { in: shops }, customerSubjectHash: null, resource: null },
      }),
      2,
    );
  });
});
