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
const { authenticate, unauthenticated, sessionStorage } = await import("../app/shopify.server");
const { action: compliance } = await import("../app/routes/webhooks.compliance");
const { action: uninstalled } = await import("../app/routes/webhooks.app.uninstalled");
const { loader: download } = await import("../app/routes/app.privacy.$requestId");
const { loader: dashboard, action: updateDashboard } = await import("../app/routes/app._index");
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
  options: { triggeredAt?: string | null; bodyShop?: string; status?: number;orders?:number[] } = {},
) {
  const uninstall = topic === "app/uninstalled";
  const path = uninstall ? "/webhooks/app/uninstalled" : "/webhooks/compliance";
  const body = JSON.stringify({
    [uninstall ? "myshopify_domain" : "shop_domain"]: options.bodyShop ?? shop,
    ...(options.orders?{[topic==="customers/data_request"?"orders_requested":"orders_to_redact"]:options.orders}:{}),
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
      ...(options.triggeredAt === null ? {} : {
        "X-Shopify-Triggered-At": options.triggeredAt ?? new Date(Date.now() + 1000).toISOString(),
      }),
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
  assert.equal(response.status, options.status ?? 200);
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

  await t.test("signed bodies cannot be routed to another tenant", async () => {
    for (const topic of ["customers/data_request", "customers/redact", "shop/redact", "app/uninstalled"]) {
      await deliver(a, topic, randomUUID(), undefined, { bodyShop: b, status: 400 });
    }
    assert.equal(await prisma.privacyRequest.count({ where }), 0);
    assert.equal(await prisma.session.count({ where }), 2);
    assert.equal(await prisma.agentReturn.count({ where }), 2);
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
      redirect: (path: string) => Response.redirect(new URL(path, "https://refund.test")),
      admin: {
        graphql: async () =>
          Response.json({
            data: {
              shop: {
                myshopifyDomain: merchant,
                plan: { partnerDevelopment: false },
                name: prefix,
                currencyCode: "CAD",
                primaryDomain: { host: merchant },
              },
              locations: { nodes: [] },
              currentAppInstallation: {
                app: { handle: "refund" },
                accessScopes: [],
                activeSubscriptions: [{
                  name: "Starter", status: "ACTIVE", test: true,
                  trialDays: 0, currentPeriodEnd: null, lineItems: [],
                }],
              },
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
  await t.test("completion closes downloads and a retry cannot rebuild the report", async () => {
    const id = randomUUID();
    await deliver(a, "customers/data_request", id);
    const complete = () => updateDashboard({
      request: new Request("https://refund.test/app", {
        method: "POST",
        body: new URLSearchParams({ intent: "resolvePrivacyRequest", requestId: id }),
      }),
      url: new URL("https://refund.test/app"), pattern: "/app", params: {}, context: {},
    });
    const receipt = () => prisma.privacyRequest.findUniqueOrThrow({ where: { id } });
    merchant = b;
    await complete();
    assert.equal((await receipt()).status, "PENDING");
    merchant = a;
    await complete();
    await deliver(a, "customers/data_request", id);
    const closed = await receipt();
    assert.equal(closed.status, "COMPLETED");
    assert.ok(closed.completedAt);
    assert.equal(closed.customerSubjectHash, null);
    assert.deepEqual(closed.reportData, {});
    await assert.rejects(exportFor(id), (e: unknown) => e instanceof Response && e.status === 404);
  });
  await t.test("report order selection",async()=>{
    const emptyId = randomUUID();
    await deliver(a, "customers/data_request", emptyId, undefined, {
      orders: [],
    });
    const empty = await prisma.privacyRequest.findUniqueOrThrow({
      where: { id: emptyId },
    });
    assert.deepEqual((empty.reportData as { returns: unknown[] }).returns, []);
    await prisma.privacyRequest.delete({ where: { id: emptyId } });
    await deliver(a, "customers/redact", randomUUID(), undefined, {
      orders: [Number.MAX_SAFE_INTEGER + 1],
      status: 400,
    });
    const reportId=randomUUID();
    const hash=randomUUID();
    await prisma.agentReturn.createMany({data:[1011,1012].map(id=>({shop:a,customerSubjectHash:hash,orderId:"gid://shopify/Order/"+id,idempotencyKey:randomUUID(),requestedLineItems:[]}))});
    await deliver(a,"customers/data_request",reportId,undefined,{orders:[1012]});
    const report=await prisma.privacyRequest.findUniqueOrThrow({where:{id:reportId}});
    assert.deepEqual((report.reportData as {returns:{orderId:string}[]}).returns.map(row=>row.orderId),["gid://shopify/Order/1012"]);
    await prisma.agentReturn.deleteMany({where:{shop:a,customerSubjectHash:hash}});
    await prisma.privacyRequest.delete({where:{id:reportId}});
  });
  await t.test(
    "customer redaction spans rotated keys, not the other customer or store",
    async () => {
      const shared=await prisma.connectionEmail.findFirstOrThrow({where:{sourceShop:a,emailHash}});
      const linked=await prisma.agentStoreLink.create({data:{connectionId:shared.connectionId,connectionEmailId:shared.id,shop:b,customerSubjectHash:emailHash}});
      const [otherCheckout]=customerIdentityHashes(emailSubject(`second-${prefix}@example.test`));
      const activeReturn = await prisma.agentReturn.create({data:{shop:a,orderId:"gid://shopify/Order/992",customerSubjectHash:otherCheckout,
        idempotencyKey:randomUUID(),requestedLineItems:[],status:"NEEDS_ATTENTION"}});
      await prisma.returnDraft.create({data:{shop:a,customerSubjectHash:otherCheckout,expiresAt}});
      await prisma.returnPostage.create({data:{
        returnKey:activeReturn.id, shipment:"shp_"+randomUUID(),
        rate:"rate_test", fulfillment:"rfo", state:"PURCHASED",
      }});
      await deliver(a,"customers/redact",randomUUID(),undefined,{orders:[992]});
      assert.equal(await prisma.returnPostage.count({where:{returnKey:activeReturn.id}}),0);
      const complete = await prisma.agentReturn.create({
        data: {
          shop: a,
          customerSubjectHash: emailHash,
          status: "RESOLVED",
          orderId: "gid://shopify/Order/993",
          requestedLineItems: [],
          idempotencyKey: randomUUID(),
        },
      });
      await deliver(a, "customers/redact", randomUUID(), undefined, {
        orders: [],
      });
      assert.equal(
        await prisma.agentReturn.findUnique({ where: { id: complete.id } }),
        null,
      );
      await deliver(a, "customers/redact");
      assert.equal(await prisma.returnDraft.count({where:{shop:a,customerSubjectHash:otherCheckout}}),0);
      assert.equal(await prisma.emailStoreExclusion.count({where:{shop:a,connectionEmail:{emailHash}}}),3);
      assert.ok(await prisma.agentStoreLink.findUnique({where:{id:linked.id}}));
      assert.equal(await prisma.emailStoreExclusion.count({where:{shop:b,connectionEmail:{emailHash}}}),0);
      for (const shop of shops) {
        const expected = shop === a ? 0 : 1;
        assert.equal(await prisma.privacyRequest.count({ where: { shop, status: "PENDING" } }), expected);
        assert.equal(await prisma.agentReturn.count({ where: { shop, customerSubjectHash:retired } }), expected);
        if(shop===a) assert.equal(await prisma.agentReturn.count({where:{shop,customerSubjectHash:{startsWith:"redacted-"}}}),2);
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
        2,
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
  await t.test("signed close and reopen allow one retry unless processing was reported", async () => {
    const { action } = await import("../app/routes/webhooks.returns");
    const { retryApprovedReturn } = await import("../app/services/automatic-return.server");
    const money = { presentmentMoney: { amount: "20.00", currencyCode: "CAD" } };
    const item = { id: "gid://shopify/LineItem/42" };
    for (const events of [
      ["close", "reopen"],
      ["process", "close", "reopen"],
      ["close", "process", "reopen"],
    ]) {
      const orderId = "gid://shopify/Order/55";
      const returnId = "gid://shopify/Return/77";
      const { id } = await prisma.agentReturn.create({ data: {
        shop: b, orderId, returnId, returnStatus: "OPEN", status: "RETURN_OPEN",
        customerSubjectHash: "test", idempotencyKey: randomUUID(), refundTiming: "IMMEDIATE",
        requestedLineItems: [{ lineItemId: item.id, quantity: 1 }], ...money.presentmentMoney,
      } });
      let payments = 0;
      const admin = { graphql: async (query: string) => {
        const data = (value: unknown) => Response.json({ data: value });
        if (query.includes("OrderRefundsForReturn")) return data({ order: { refunds: payments ? [{
          id: "gid://shopify/Refund/99", return: { id: returnId }, totalRefundedSet: money,
          transactions: { nodes: [{ kind: "REFUND", status: "SUCCESS" }], pageInfo: { hasNextPage: false } },
        }] : [] } });
        if (query.includes("ReturnStatusForRetry")) return data({ return: { status: "OPEN", order: { id: orderId } } });
        if (query.includes("ReturnDetailsForProcessing")) return data({ return: {
          returnLineItems: { nodes: [{ id: "gid://shopify/ReturnLineItem/1", quantity: 1, fulfillmentLineItem: { lineItem: item } }] },
          reverseFulfillmentOrders: { nodes: [] },
        } });
        if (query.includes("SuggestedReturnOutcome")) return data({ return: {
          exchangeLineItems: { nodes: [] },
          suggestedFinancialOutcome: { financialTransfer: {
            amount: money, suggestedTransactions: [{
              amountSet: money, gateway: "shopify_payments",
              parentTransaction: { id: "gid://shopify/OrderTransaction/7", gateway: "shopify_payments", manualPaymentGateway: false },
            }],
          } },
        } });
        if (query.includes("ProcessAutomaticReturn")) {
          payments++;
          return data({ returnProcess: { return: { id: returnId, status: "OPEN" }, userErrors: [] } });
        }
        throw new Error("Unexpected Shopify call");
      } };
      try {
        for (const event of events) {
          const body = JSON.stringify({ admin_graphql_api_id: returnId });
          const request = new Request("https://refund.test/webhooks/returns", {
            method: "POST", body, headers: {
              "Content-Type": "application/json", "X-Shopify-Shop-Domain": b,
              "X-Shopify-Topic": "returns/" + event, "X-Shopify-API-Version": "2026-07",
              "X-Shopify-Webhook-Id": randomUUID(),
              "X-Shopify-Hmac-Sha256": createHmac("sha256", "synthetic-signing-key").update(body).digest("base64"),
            },
          });
          const response = await action({ request, url: new URL(request.url), pattern: "/webhooks/returns", params: {}, context: {} });
          assert.equal(response.status, 200);
        }
        const row = await prisma.agentReturn.findUniqueOrThrow({ where: { id } });
        if (events.includes("process")) {
          assert.equal(row.returnStatus, "PROCESSED");
          await assert.rejects(retryApprovedReturn(b, id, admin), /already have been sent/);
          assert.equal(payments, 0);
        } else {
          assert.equal(row.returnStatus, "CLOSED");
          const result = await retryApprovedReturn(b, id, admin);
          assert.equal(result.refundStatus, "SUCCESS");
          await assert.rejects(retryApprovedReturn(b, id, admin));
          assert.equal(payments, 1);
        }
      } finally {
        await prisma.agentReturn.delete({ where: { id } });
      }
    }
  });
  await t.test("SDK rotation persists the replacement without changing installation time", async () => {
    const { abstractFetch, setAbstractFetchFunc } = await import("@shopify/shopify-api/runtime");
    const key = { id: `offline_${b}` };
    const before = await prisma.session.update({
      where: key,
      // The SDK deserializes Unix epoch zero as an absent expiry.
      data: { expires: new Date(Date.now() - 60_000), refreshToken: "fixture-refresh" },
    });
    let calls = 0;
    setAbstractFetchFunc(async () => {
      calls++;
      return Response.json({
        access_token: "fixture-rotated",
        refresh_token: "fixture-rotated-refresh",
        expires_in: 3600,
        refresh_token_expires_in: 86400,
        scope: "",
      });
    });
    try {
      await unauthenticated.admin(b);
      await unauthenticated.admin(b);
      const rotated = await prisma.session.findUniqueOrThrow({ where: key });
      assert.equal(calls, 1);
      assert.equal(rotated.accessToken, "fixture-rotated");
      assert.equal(rotated.refreshToken, "fixture-rotated-refresh");
      assert.deepEqual(rotated.lastAuthenticatedAt, before.lastAuthenticatedAt);
    } finally {
      setAbstractFetchFunc(abstractFetch);
    }
  });
  await t.test("a concurrent refresh uses the saved credentials, never the losing pair", async () => {
    const { abstractFetch, setAbstractFetchFunc } = await import("@shopify/shopify-api/runtime");
    const where = { id: `offline_${b}` };
    await prisma.session.update({
      where,
      data: { expires: new Date(Date.now() - 60_000), lastAuthenticatedAt: new Date(Date.now() - 120_000) },
    });
    setAbstractFetchFunc(async () => {
      // Another request commits first, while this request is still awaiting Shopify.
      await prisma.session.update({ where, data: {
        accessToken: "winner", refreshToken: "winner-refresh", expires: expiresAt,
      } });
      return Response.json({
        access_token: "discard", refresh_token: "discard-refresh",
        expires_in: 3600, refresh_token_expires_in: 86400, scope: "",
      });
    });
    try {
      const { session } = await unauthenticated.admin(b);
      assert.equal(session.accessToken, "winner");
      assert.equal(session.refreshToken, "winner-refresh");
      assert.equal((await prisma.session.findUniqueOrThrow({ where })).accessToken, "winner");
    } finally {
      setAbstractFetchFunc(abstractFetch);
    }
  });
  await t.test("reinstall is protected before afterAuth and a late refresh cannot replace it", async () => {
    const { Session } = await import("@shopify/shopify-app-react-router/server");
    const { abstractFetch, setAbstractFetchFunc } = await import("@shopify/shopify-api/runtime");
    const id = `offline_${b}`;
    const triggeredAt = new Date(Date.now() - 60_000).toISOString();
    await prisma.session.update({
      where: { id },
      data: {
        lastAuthenticatedAt: new Date(Date.now() - 120_000),
        expires: new Date(Date.now() - 90_000),
      },
    });
    const old = await sessionStorage.loadSession(id);
    assert.ok(old);
    let started!: () => void;
    let resume!: () => void;
    const refreshing = new Promise<void>((resolve) => { started = resolve; });
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    setAbstractFetchFunc(async () => {
      started();
      await paused;
      return Response.json({
        access_token: "stale-access", refresh_token: "stale-refresh",
        expires_in: 3600, refresh_token_expires_in: 86400, scope: "",
      });
    });
    const pending = unauthenticated.admin(b);
    try {
      await Promise.race([refreshing, pending.then(() => assert.fail("refresh did not start"))]);
      // Replace an existing row and deliver both events before the SDK can
      // invoke afterAuth. No second write should be needed for protection.
      await sessionStorage.storeSession(new Session({
        id, shop: b, state: "new", isOnline: false, accessToken: "new-access",
        refreshToken: "new-refresh", expires: expiresAt,
      }));
      await deliver(b, "app/uninstalled", randomUUID(), undefined, { triggeredAt });
      await deliver(b, "shop/redact", randomUUID(), undefined, { triggeredAt });
      old.accessToken = undefined;
      await sessionStorage.storeSession(old);
    } finally {
      resume();
      setAbstractFetchFunc(abstractFetch);
      await assert.rejects(pending, /Offline session changed during refresh/);
    }
    const current = await prisma.session.findUniqueOrThrow({ where: { id } });
    assert.ok(current.lastAuthenticatedAt && current.lastAuthenticatedAt > new Date(triggeredAt));
    assert.equal(current.accessToken, "new-access");
    assert.equal(current.refreshToken, "new-refresh");
    assert.equal(await prisma.agentReturn.count({ where: { shop: b } }), 1);
  });
  await t.test("old or undated erasure events cannot wipe a newer installation", async () => {
    const { lastAuthenticatedAt } = await prisma.session.findUniqueOrThrow({
      where: { id: `offline_${b}` },
    });
    assert.ok(lastAuthenticatedAt);
    const triggeredAt = new Date(lastAuthenticatedAt.getTime() - 1).toISOString();
    for (const topic of ["app/uninstalled", "shop/redact"]) {
      await deliver(b, topic, randomUUID(), undefined, { triggeredAt });
      await deliver(b, topic, randomUUID(), undefined, { triggeredAt: null, status: 503 });
      await deliver(b, topic, randomUUID(), undefined, { triggeredAt: "invalid", status: 503 });
    }
    assert.equal(await prisma.session.count({ where: { shop: b } }), 1);
    assert.equal(await prisma.agentReturn.count({ where: { shop: b } }), 1);
    assert.equal(await prisma.privacyRequest.count({ where: { shop: b } }), 1);
  });

  await t.test("shop erasure and uninstall are repeatable and tenant-scoped", async (erasure) => {
    // Existing installations predate the migration and still need erasure.
    await prisma.session.updateMany({ where: { shop: a }, data: { lastAuthenticatedAt: null } });
    await deliver(a, "shop/redact");
    await deliver(a, "shop/redact");
    assert.equal(await prisma.returnDraft.count({ where: { shop: a } }), 0);
    assert.equal(await prisma.session.count({ where: { shop: b } }), 1);
    assert.equal(await prisma.agentReturn.count({ where: { shop: b } }), 1);

    const uninstallId = randomUUID();
    const triggeredAt = new Date().toISOString();
    await erasure.test("an expired token cannot prevent signed uninstall", async () => {
      const { abstractFetch, setAbstractFetchFunc } = await import("@shopify/shopify-api/runtime");
      await prisma.session.update({
        where: { id: `offline_${b}` },
        data: { expires: new Date(Date.now() - 60000), refreshToken: "refused" },
      });
      let calls = 0;
      setAbstractFetchFunc(async () => {
        calls++;
        return new Response(null, { status: 401 });
      });
      try {
        await deliver(b, "app/uninstalled", uninstallId, undefined, { triggeredAt });
        assert.equal(calls, 0);
        assert.equal(await prisma.session.count({ where: { shop: b } }), 0);
      } finally {
        setAbstractFetchFunc(abstractFetch);
      }
    });
    await deliver(b, "app/uninstalled", uninstallId, undefined, { triggeredAt });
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
    // A retry can also arrive after a fresh offline session has been saved.
    await prisma.session.create({
      data: {
        id: `offline_${b}`, shop: b, state: "reinstalled", isOnline: false,
        accessToken: "fixture-new-install",
        lastAuthenticatedAt: new Date(Date.parse(triggeredAt) + 1000),
      },
    });
    await deliver(b, "app/uninstalled", uninstallId, undefined, { triggeredAt });
    assert.equal(await prisma.session.count({ where: { shop: b, state: "reinstalled" } }), 1);
  });
});

// Two stores with the same two shoppers. Every row that a request about one
// store or one shopper must leave alone belongs to someone else here.
test("a request about one store or shopper never touches another's records", async (t) => {
  const run = randomUUID().slice(0, 8);
  const mine = `mine-${run}.myshopify.com`;
  const other = `other-${run}.myshopify.com`;
  const both = { shop: { in: [mine, other] } };
  const ann = { id: 201, email: `ann-${run}@example.test` };
  const bob = { id: 202, email: `bob-${run}@example.test` };
  const hashOf = (email: string) => customerIdentityHashes(emailSubject(email))[0];
  const connections: string[] = [];
  const orderFor = (shop: string, person: typeof ann) =>
    `gid://shopify/Order/${shop === mine ? person.id : person.id + 100}`;

  async function fill(shop: string) {
    await prisma.session.create({
      data: {
        id: `offline_${shop}`, shop, isOnline: false, state: "synthetic",
        accessToken: "unused-fixture", lastAuthenticatedAt: null,
      },
    });
    await prisma.storePolicy.create({ data: { shop } });
    await prisma.merchantDirectory.create({
      data: { shop, primaryDomain: shop, name: `Store ${shop}` },
    });
    await prisma.merchantOpportunity.create({
      data: { id: shop, knownShop: shop, merchantLabel: shop, kind: "ci", source: "ci", expiresAt },
    });
    await prisma.webhookReceipt.create({ data: { id: `receipt-${shop}`, shop, topic: "ci" } });
    await prisma.fundedReturnSandbox.create({ data: { shop, id: "case", snapshot: {} } });
    await prisma.fundedEntitlement.create({
      data: { id: `unit-${shop}`, shop, caseId: "case", orderId: "gid://shopify/Order/1", lineItemId: "gid://shopify/LineItem/1", quantity: 1 },
    });
    await prisma.fundedPaymentIntent.create({
      data: { id: `intent-${shop}`, shop, caseId: "case", operation: "PAYOUT", attempt: 1, amountMinor: 1, currency: "CAD", provider: "ci" },
    });
    await prisma.fundedPaymentEvent.create({
      data: { provider: "ci", providerEventId: shop, source: "LOOKUP", shop, status: "ci", disposition: "ci", payload: {} },
    });
    await prisma.fundedSandboxProviderPayment.create({
      data: { idempotencyKey: `payment-${shop}`, shop, operation: "PAYOUT", amountMinor: 1, currency: "CAD", scenario: "ci" },
    });
    for (const person of [ann, bob]) {
      const customerSubjectHash = hashOf(person.email);
      const sessionId = randomUUID();
      const connection = await prisma.agentConnection.create({
        data: { clientId: `${person.id}-${shop}`, scopes: [], browserHash: run, expiresAt },
      });
      connections.push(connection.id);
      const email = await prisma.connectionEmail.create({
        data: {
          connectionId: connection.id, sealedEmail: "sealed", emailHash: customerSubjectHash,
          source: "CHAT", sourceShop: shop,
        },
      });
      await prisma.customerReturnSession.create({
        data: { id: sessionId, shop, customerSubjectHash, csrfToken: "fixture", expiresAt },
      });
      await prisma.agentStoreLink.create({
        data: { connectionId: connection.id, shop, customerSubjectHash, connectionEmailId: email.id },
      });
      await prisma.agentStoreLinkRequest.create({
        data: { id: randomUUID(), connectionId: connection.id, shop, csrfToken: "fixture", expiresAt },
      });
      await prisma.emailVerification.create({
        data: {
          id: randomUUID(), connectionId: connection.id, shop, sealedEmail: "sealed",
          emailHash: customerSubjectHash, matchNumber: 1, csrfToken: "fixture", expiresAt,
        },
      });
      await prisma.agentAccessGrant.create({
        data: {
          tokenHash: randomUUID(), publicId: randomUUID(), sessionId, shop, customerSubjectHash,
          clientId: `${person.id}-${shop}`, resource: "ci", scopes: [], expiresAt,
        },
      });
      await prisma.agentOAuthRequest.create({
        data: {
          id: randomUUID(), clientId: `${person.id}-${shop}`, shop, resource: "ci", redirectUri: "ci",
          scopes: [], codeChallenge: "ci", browserHash: run, csrfToken: "fixture", sessionId, expiresAt,
        },
      });
      await prisma.returnDraft.create({ data: { shop, customerSubjectHash, expiresAt } });
      await prisma.privacyRequest.create({
        data: { id: randomUUID(), shop, type: "ci", customerSubjectHash, reportData: {} },
      });
      await prisma.personalDataAccess.create({
        data: {
          shop, actor: "CUSTOMER", source: "ASSISTANT", action: "READ_CUSTOMER_ORDERS",
          customerSubjectHash, resource: orderFor(shop, person), expiresAt,
        },
      });
      for (const [suffix, state] of [
        ["a", { status: "AWAITING_ITEM", returnStatus: "OPEN", refundId: null, refundStatus: null }],
        ["b", { status: "REFUND_SUBMITTED", returnStatus: "OPEN", refundId: `refund-${person.id}-${shop}`, refundStatus: "PENDING" }],
      ] as const)
        await prisma.agentReturn.create({
          data: {
            shop, customerSubjectHash, orderId: orderFor(shop, person), orderName: `#${person.id}`,
            returnId: `gid://shopify/Return/${person.id}${suffix === "a" ? 1 : 2}${shop === mine ? 1 : 2}`,
            idempotencyKey: randomUUID(), requestedLineItems: [], ...state,
          },
        });
    }
  }
  // Everything held for one store, optionally for one shopper only.
  async function held(shop: string, customerSubjectHash?: string) {
    const where = { shop, ...(customerSubjectHash ? { customerSubjectHash } : {}) };
    const byEmail = { shop, ...(customerSubjectHash ? { emailHash: customerSubjectHash } : {}) };
    const order = { orderBy: { createdAt: "asc" } } as const;
    return {
      returns: await prisma.agentReturn.findMany({ where, orderBy: { returnId: "asc" } }),
      drafts: await prisma.returnDraft.findMany({ where, ...order }),
      sessions: await prisma.customerReturnSession.findMany({ where, ...order }),
      links: await prisma.agentStoreLink.findMany({ where, ...order }),
      grants: await prisma.agentAccessGrant.findMany({ where, ...order }),
      requests: await prisma.privacyRequest.findMany({ where, ...order }),
      log: await prisma.personalDataAccess.findMany({ where, orderBy: { id: "asc" } }),
      checks: await prisma.emailVerification.findMany({ where: byEmail, ...order }),
      emails: await prisma.connectionEmail.findMany({
        where: { sourceShop: shop, ...(customerSubjectHash ? { emailHash: customerSubjectHash } : {}) },
        orderBy: { id: "asc" },
      }),
      ...(customerSubjectHash ? {} : {
        installs: await prisma.session.findMany({ where }),
        policy: await prisma.storePolicy.findMany({ where }),
        directory: await prisma.merchantDirectory.findMany({ where }),
        opportunities: await prisma.merchantOpportunity.findMany({ where: { knownShop: shop } }),
        linkRequests: await prisma.agentStoreLinkRequest.findMany({ where, ...order }),
        signIns: await prisma.agentOAuthRequest.findMany({ where, ...order }),
        receipts: await prisma.webhookReceipt.findMany({ where: { shop, topic: "ci" } }),
        cases: await prisma.fundedReturnSandbox.findMany({ where }),
        units: await prisma.fundedEntitlement.findMany({ where }),
        intents: await prisma.fundedPaymentIntent.findMany({ where }),
        events: await prisma.fundedPaymentEvent.findMany({ where }),
        payments: await prisma.fundedSandboxProviderPayment.findMany({ where }),
      }),
    };
  }
  async function empty() {
    await prisma.agentConnection.deleteMany({ where: { id: { in: connections.splice(0) } } });
    await prisma.merchantOpportunity.deleteMany({ where: { knownShop: { in: [mine, other] } } });
    await prisma.personalDataAccess.deleteMany({
      where: { OR: [both, { resource: { in: [mine, other].flatMap((shop) => [ann, bob].map((p) => orderFor(shop, p))) } }] },
    });
    await prisma.agentAccessGrant.deleteMany({ where: both });
    await prisma.agentOAuthRequest.deleteMany({ where: both });
    await prisma.customerReturnSession.deleteMany({ where: both });
    await prisma.returnDraft.deleteMany({ where: both });
    await prisma.agentReturn.deleteMany({ where: both });
    await prisma.privacyRequest.deleteMany({ where: both });
    await prisma.webhookReceipt.deleteMany({ where: both });
    await prisma.fundedReturnSandbox.deleteMany({ where: both });
    await prisma.fundedEntitlement.deleteMany({ where: both });
    await prisma.fundedPaymentIntent.deleteMany({ where: both });
    await prisma.fundedPaymentEvent.deleteMany({ where: both });
    await prisma.fundedSandboxProviderPayment.deleteMany({ where: both });
    await prisma.merchantDirectory.deleteMany({ where: both });
    await prisma.storePolicy.deleteMany({ where: both });
    await prisma.session.deleteMany({ where: both });
  }
  async function signed(path: string, topic: string, payload: Record<string, unknown>) {
    const body = JSON.stringify(payload);
    const { action } = path === "returns"
      ? await import("../app/routes/webhooks.returns")
      : path === "refunds"
        ? await import("../app/routes/webhooks.refunds")
        : { action: compliance };
    const request = new Request(`https://refund.test/webhooks/${path}`, {
      method: "POST", body, headers: {
        "Content-Type": "application/json", "X-Shopify-Shop-Domain": mine,
        "X-Shopify-Topic": topic, "X-Shopify-API-Version": "2026-07",
        "X-Shopify-Webhook-Id": randomUUID(),
        "X-Shopify-Triggered-At": new Date(Date.now() + 1000).toISOString(),
        "X-Shopify-Hmac-Sha256": createHmac("sha256", "synthetic-signing-key").update(body).digest("base64"),
      },
    });
    const response = await action({
      request, url: new URL(request.url), pattern: `/webhooks/${path}`, params: {}, context: {},
    });
    assert.equal(response.status, 200);
  }
  t.after(empty);
  async function start() {
    await empty();
    await fill(mine);
    await fill(other);
  }

  await t.test("erasing a store empties it and leaves every other store as it was", async () => {
    await start();
    const before = await held(other);
    await signed("compliance", "shop/redact", { shop_domain: mine });
    assert.deepEqual(await held(other), before);
    for (const [name, rows] of Object.entries(await held(mine)))
      assert.equal(rows.length, 0, `${name} of the erased store are gone`);
  });

  await t.test("erasing one shopper leaves the store's other shoppers and other stores as they were", async () => {
    await start();
    const [bobBefore, otherBefore] = [await held(mine, hashOf(bob.email)), await held(other)];
    await signed("compliance", "customers/redact", {
      shop_domain: mine, customer: ann, orders_to_redact: [ann.id],
    });
    assert.deepEqual(await held(mine, hashOf(bob.email)), bobBefore);
    assert.deepEqual(await held(other), otherBefore);
    for (const [name, rows] of Object.entries(await held(mine, hashOf(ann.email))))
      assert.equal(rows.length, 0, `${name} of the erased shopper are gone`);
  });

  await t.test("a data request reports one shopper at one store", async () => {
    await start();
    await signed("compliance", "customers/data_request", { shop_domain: mine, customer: ann });
    const { reportData } = await prisma.privacyRequest.findFirstOrThrow({
      where: { shop: mine, type: "CUSTOMERS_DATA_REQUEST" },
    });
    const report = reportData as Record<string, Array<Record<string, unknown>>>;
    assert.deepEqual(report.returns.map((row) => row.orderId), [orderFor(mine, ann), orderFor(mine, ann)]);
    assert.equal(report.returnDrafts.length, 1);
    for (const name of ["assistantAuthorizations", "assistantAccess", "assistantStoreLinks", "assistantConfirmedEmails"])
      assert.deepEqual(report[name].map((row) => row.clientId), [`${ann.id}-${mine}`], name);
  });

  await t.test("a return event changes only its own return", async () => {
    await start();
    const all = () => prisma.agentReturn.findMany({ where: both, orderBy: { returnId: "asc" } });
    for (const [topic, status] of [["returns/process", "PROCESSED"], ["returns/cancel", "CANCELLED"]]) {
      const before = await all();
      const target = before.find((row) =>
        row.shop === mine && row.orderId === orderFor(mine, topic === "returns/process" ? ann : bob) && !row.refundId,
      )!;
      await signed("returns", topic, { admin_graphql_api_id: target.returnId });
      const after = await all();
      const changed = after.find((row) => row.id === target.id)!;
      assert.equal(changed.returnStatus, status);
      assert.equal(changed.status, "NEEDS_ATTENTION");
      assert.deepEqual(after.filter((row) => row.id !== target.id), before.filter((row) => row.id !== target.id));
    }
  });

  await t.test("a refund event changes only its own refund", async () => {
    await start();
    const all = () => prisma.agentReturn.findMany({ where: both, orderBy: { returnId: "asc" } });
    for (const [transaction, status] of [["success", "REFUND_RECORDED"], ["failure", "NEEDS_ATTENTION"]]) {
      const before = await all();
      const target = before.find((row) => row.refundId === `refund-${ann.id}-${mine}`)!;
      await signed("refunds", "refunds/create", {
        admin_graphql_api_id: target.refundId,
        transactions: [{ kind: "refund", status: transaction }],
      });
      const after = await all();
      assert.equal(after.find((row) => row.id === target.id)!.status, status);
      assert.deepEqual(after.filter((row) => row.id !== target.id), before.filter((row) => row.id !== target.id));
      await prisma.agentReturn.update({
        where: { id: target.id }, data: { status: "REFUND_SUBMITTED", refundStatus: "PENDING" },
      });
    }
  });
});
