import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import prisma from "../db.server";
import {
  AgentAccessError,
  StoreLinkRequiredError,
  allStoresResource,
  connectorResource,
  authorizeConnection,
  connectionStore,
  isConnectionResource,
  issueConnectionGrant,
  endConnection,
  revokeAgentGrant,
  storeLinkAccess,
  storeLinkCustomerContext,
  storeLinkEmailContext,
} from "./agent-access.server";
import { connectionEmailContext } from "./connection-email.server";
import {
  customerIdentityHash,
  digest,
  randomToken,
  refundSecrets,
  seal,
  unsealWithRotation,
} from "./customer-security.server";

const shop = "example.myshopify.com";
const resource = "https://refund.test/mcp/example.myshopify.com";
const now = Date.now();

function mockDelegate(
  t: TestContext,
  target: object,
  name: string,
  implementation: (...args: never[]) => unknown,
) {
  const original = Reflect.get(target, name);
  const mock = t.mock.fn(implementation);
  Reflect.set(target, name, mock);
  t.after(() => Reflect.set(target, name, original));
  return mock;
}

function session() {
  return {
    id: "session",
    shop,
    accessToken: seal("upstream-shopify-secret", `session:${shop}`),
    customerSubjectHash: "customer-a",
    expiresAt: new Date(now + 120_000),
  };
}

function setup(t: TestContext) {
  process.env.SHOPIFY_APP_URL = "https://refund.test";
  process.env.SHOPIFY_API_SECRET ||= "test-secret";
  const token = `rfa_${randomToken()}`;
  const grant = {
    tokenHash: digest(token),
    sessionId: "session",
    shop,
    clientId: "registered-client-a",
    resource,
    customerSubjectHash: "customer-a",
    scopes: ["returns:read"],
    expiresAt: new Date(now + 60_000),
    revokedAt: null as Date | null,
    session: session(),
  };
  const find = mockDelegate(
    t,
    prisma.agentAccessGrant,
    "findUnique",
    async ({ where }: { where: { tokenHash: string } }) =>
      where.tokenHash === grant.tokenHash ? grant : null,
  );
  mockDelegate(t, prisma.session, "findFirst", async () => ({
    id: "offline_store",
  }));
  mockDelegate(t, prisma.connectionEmail, "findMany", async () => []);
  return { token, grant, find };
}

test("every Gooper.io MCP address is the same network-wide connection resource", () => {
  process.env.SHOPIFY_APP_URL = "https://refund.test";
  assert.equal(isConnectionResource(allStoresResource()), true);
  assert.equal(isConnectionResource(connectorResource()), true);
  assert.equal(connectorResource(), "https://refund.test/mcp");
  assert.equal(isConnectionResource(resource), true);
  assert.equal(isConnectionResource(new URL(resource)), true);
  for (const value of [
    "https://evil.test/mcp/stores",
    "https://evil.test/mcp/example.myshopify.com",
    `${resource}/`,
    `${resource}?next=evil`,
    "https://refund.test/mcp/EXAMPLE.myshopify.com",
    "https://refund.test/mcp/not-a-store.com",
    "https://refund.test/mcp/",
    null,
  ])
    assert.equal(isConnectionResource(value), false, String(value));
});

test("actual MCP endpoints are quote-only for ChatGPT and unknown legacy grants", async (t) => {
  const { action: mcp } = await import("../routes/mcp");
  const { action: stores } = await import("../routes/mcp.stores");
  const { action: store } = await import("../routes/mcp.$shop");
  const { token, grant } = setup(t);
  // Legacy grants may still have the submit scope. Only the sealed OAuth
  // client bound to the grant can permit submissions, not request headers.
  grant.scopes.push("returns:quote", "returns:submit");
  Object.assign(grant, {
    connection: {
      id: "shopper-connection",
      clientId: grant.clientId,
      expiresAt: new Date(now + 120_000),
      revokedAt: null,
    },
  });
  const claudeUri = "https://claude.ai/api/mcp/auth_callback";
  const chatGptUri = "https://chatgpt.com/connector_platform_oauth_redirect";
  let registration: unknown = [chatGptUri];
  const upstream = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("No fetch should occur");
  });
  mockDelegate(t, prisma.agentOAuthClient, "findUnique", async () => {
    if (!registration) return null;
    if (registration === "unavailable") throw new Error("Unavailable");
    return {
      sealedInformation: seal(JSON.stringify({
        client_id: grant.clientId,
        client_name: "Claude",
        redirect_uris: registration,
      }), `agent-client:${grant.clientId}`),
    };
  });

  function call(url: string, method: string, action = mcp) {
    return action({
      params: { shop },
      url: new URL(url),
      pattern: new URL(url).pathname,
      context: {},
      request: new Request(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
          "User-Agent": "Claude",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method,
          id: 1,
          ...(method === "tools/call" ? { params: { name: "confirm_return" } } : {}),
        }),
      }),
    });
  }
  const networkUrls = [
    [connectorResource(), mcp],
    [allStoresResource(), stores],
    [resource, store],
  ] as const;
  for (const [url, action] of networkUrls) {
    const listing = await call(url, "tools/list", action);
    assert.equal(listing.status, 200);
    const listed = (await listing.json()).result.tools.map((tool: { name: string }) => tool.name);
    assert.ok(listed.includes("quote_return"));
    assert.ok(!listed.includes("confirm_return"));
    assert.ok(!listed.includes("add_return_tracking"));
    const denied = await call(url, "tools/call", action);
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get("WWW-Authenticate"), null);
    const failure = await denied.json();
    assert.equal(failure.error, "submission_unavailable");
    assert.equal(failure.refundSubmitted, false);
  }
  for (const invalid of [null, "unavailable", [claudeUri, chatGptUri], ["https://claude.ai.example.com/api/mcp/auth_callback"]]) {
    registration = invalid;
    assert.equal((await call(connectorResource(), "tools/call")).status, 403);
    assert.equal((await call(connectorResource(), "tools/list")).status, 200);
  }
  registration = [claudeUri];
  const listing = (await (await call(connectorResource(), "tools/list")).json()).result.tools;
  assert.ok(listing.some((tool: { name: string }) => tool.name === "confirm_return"));
  assert.equal(upstream.mock.callCount(), 0);
});

test("browser credentials, Shopify tokens, unknown tokens and retired single-store grants open nothing", async (t) => {
  const { find, token } = setup(t);
  for (const header of [
    null,
    "Bearer shopify-token",
    "Bearer eyJ.jwt.token",
    "Bearer cookie",
    "Bearer rfa_short",
  ]) {
    await assert.rejects(authorizeConnection(header), AgentAccessError);
  }
  assert.equal(find.mock.callCount(), 0);
  await assert.rejects(
    authorizeConnection(`Bearer rfa_${randomToken()}`),
    AgentAccessError,
  );
  assert.equal(find.mock.callCount(), 1);
  // A grant from a retired single-store connection has no connection.
  await assert.rejects(authorizeConnection(`Bearer ${token}`, undefined, now), AgentAccessError);
});

test("revocation is restricted to the authenticated session's own grant or the customer's store link", async (t) => {
  setup(t);
  const update = mockDelegate(
    t,
    prisma.agentAccessGrant,
    "updateMany",
    async () => ({ count: 0 }),
  );
  mockDelegate(t, prisma.customerReturnSession, "findUnique", async () => ({
    shop,
    customerSubjectHash: "customer-a",
  }));
  mockDelegate(t, prisma, "$transaction", async (run: (tx: typeof prisma) => Promise<unknown>) => run(prisma));
  mockDelegate(t, prisma.agentStoreLink, "findFirst", async () => ({connectionId:"mine"}));
  const exclude=mockDelegate(t,prisma,"$executeRaw",async()=>1);
  mockDelegate(t,prisma.emailVerification,"deleteMany",async()=>({count:0}));
  const unlink = mockDelegate(
    t,
    prisma.agentStoreLink,
    "deleteMany",
    async () => ({ count: 1 }),
  );
  const publicId = "5b1d6a52-2f0e-4b5e-9c1a-7d8e6f4a3b21";
  assert.deepEqual(await revokeAgentGrant(publicId, "authenticated-session"), {
    count: 1,
  });
  assert.equal(exclude.mock.callCount(),2);
  assert.deepEqual(unlink.mock.calls[0].arguments[0], {
    where: { id: publicId, shop, customerSubjectHash: "customer-a" },
  });
  assert.deepEqual(update.mock.calls[0].arguments[0], {
    where: {
      publicId,
      sessionId: "authenticated-session",
      revokedAt: null,
    },
    data: {
      revokedAt: (
        update.mock.calls[0].arguments[0] as { data: { revokedAt: Date } }
      ).data.revokedAt,
    },
  });
});

test("a connection grant holds no Shopify credential, and a store's address opens the same connection", async (t) => {
  const { token, grant } = setup(t);
  const connectionId = "0d9b7c1e-5a4f-4e2b-8c3d-1f6a7b8c9d0e";
  const connection = {
    id: connectionId,
    clientId: "registered-client-a",
    scopes: ["returns:read", "returns:quote"],
    browserHash: "browser",
    expiresAt: new Date(now + 30 * 86_400_000),
    revokedAt: null as Date | null,
  };
  mockDelegate(t, prisma.agentConnection, "findUnique", async () => connection);
  const kept = mockDelegate(t, prisma.agentConnection, "update", async () => connection);
  const records: Record<string, unknown>[] = [];
  mockDelegate(
    t,
    prisma.agentAccessGrant,
    "create",
    async ({ data }: { data: Record<string, unknown> }) => {
      records.push(data);
      return data;
    },
  );
  const input = {
    connectionId,
    clientId: "registered-client-a",
    resource: allStoresResource(),
    scopes: ["returns:read"],
  };
  for (const patch of [
    { clientId: "other-client" },
    { resource: `${resource}/` },
    { resource: "https://evil.test/mcp/stores" },
    { scopes: ["returns:submit"] },
    { connectionId: "not-a-uuid" },
  ])
    await assert.rejects(issueConnectionGrant({ ...input, ...patch }, now));
  const issued = await issueConnectionGrant(input, now, prisma, true);
  assert.equal(records.length, 1);
  // A store's address saved from an older setup page connects the network too.
  await issueConnectionGrant({ ...input, resource }, now);
  assert.equal(records[1].resource, resource);
  assert.equal(records[0].connectionId, connectionId);
  assert.equal(records[0].sessionId, undefined);
  assert.equal(records[0].shop, undefined);
  assert.equal(issued.expiresAt.getTime(), now + 60 * 60_000);
  // Every grant, including a refresh, keeps the connection for another year.
  assert.equal(
    (records[0].refreshExpiresAt as Date).getTime(),
    now + 365 * 86_400_000,
  );
  assert.deepEqual(kept.mock.calls[0].arguments[0], {
    where: { id: connectionId },
    data: { expiresAt: new Date(now + 365 * 86_400_000) },
  });
  connection.revokedAt = new Date(now);
  await assert.rejects(issueConnectionGrant(input, now), AgentAccessError);
  connection.revokedAt = null;

  // The same token lookup, now shaped as a connection grant.
  Object.assign(grant, {
    connectionId,
    connection,
    resource: allStoresResource(),
    shop: null,
    session: null,
  });
  assert.deepEqual(await authorizeConnection(`Bearer ${token}`, "returns:read", now), {
    connectionId,
    clientId: "registered-client-a",
    scopes: ["returns:read"],
  });
  mockDelegate(t, prisma.agentOAuthClient, "findUnique", async () => ({
    sealedInformation: seal(JSON.stringify({
      client_id: grant.clientId,
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
    }), `agent-client:${grant.clientId}`),
  }));
  await assert.rejects(
    authorizeConnection(`Bearer ${token}`, "returns:submit", now),
    (error) =>
      error instanceof AgentAccessError && error.code === "insufficient_scope",
  );
  await assert.rejects(
    authorizeConnection(`Bearer ${token}`, "returns:read", connection.expiresAt.getTime()),
    AgentAccessError,
  );
});

test("a store link uses the live sign-in, then the verified customer only where the store allows it", async (t) => {
  setup(t);
  const connectionId = "0d9b7c1e-5a4f-4e2b-8c3d-1f6a7b8c9d0e";
  const customerId = "gid://shopify/Customer/42";
  const subject = customerIdentityHash(customerId);
  let link: unknown = null;
  let policy: unknown = null;
  let scope = "read_orders,read_returns";
  const find = mockDelegate(t, prisma.agentStoreLink, "findUnique", async () => link);
  mockDelegate(t, prisma.storePolicy, "findUnique", async () => policy);
  mockDelegate(t, prisma.session, "findFirst", async () => ({
    id: "offline_store",
    scope,
  }));
  const used = mockDelegate(t, prisma.agentStoreLink, "updateMany", async () => ({
    count: 1,
  }));
  const expired = (error: unknown) =>
    error instanceof StoreLinkRequiredError && error.reason === "expired";
  // With no Shopify sign-in to fall back on, such a store isn't available.
  const notReady = (error: unknown) =>
    error instanceof StoreLinkRequiredError && error.reason === "store_not_ready";

  await assert.rejects(
    connectionStore(connectionId, shop, now),
    (error) =>
      error instanceof StoreLinkRequiredError &&
      error.shop === shop &&
      error.reason === "store_not_ready",
  );
  assert.deepEqual(find.mock.calls[0].arguments[0], {
    where: { connectionId_shop: { connectionId, shop } },
    include: { session: true },
  });

  const base = {
    id: "link",
    connectionId,
    shop,
    customerSubjectHash: subject,
    sealedCustomerId: seal(customerId, storeLinkCustomerContext(connectionId, shop)),
    lastUsedAt: new Date(now - 2 * 3_600_000),
  };
  link = {
    ...base,
    session: { ...session(), customerSubjectHash: subject, draftId: "draft" },
  };
  assert.deepEqual(await connectionStore(connectionId, shop, now), {
    shop,
    customerToken: "upstream-shopify-secret",
    customerSubjectHash: subject,
    draftId: "draft",
  });
  assert.equal(used.mock.callCount(), 1);

  // The Shopify session ended: only a store that confirmed its return rules
  // keeps the link.
  link = { ...base, session: null };
  await assert.rejects(connectionStore(connectionId, shop, now), notReady);
  policy = {
    verifiedStoreLinks: true,
    returnRulesConfirmedAt: new Date(now),
    finalSaleCollectionIds: [],
  };
  assert.deepEqual(await connectionStore(connectionId, shop, now), {
    shop,
    customerToken: { customerId },
    customerSubjectHash: subject,
    draftId: null,
  });
  for (const patch of [
    { returnRulesConfirmedAt: null },
    { verifiedStoreLinks: false },
    // Final-sale collections can't be checked without product access.
    { finalSaleCollectionIds: ["gid://shopify/Collection/1"] },
  ]) {
    policy = {
      verifiedStoreLinks: true,
      returnRulesConfirmedAt: new Date(now),
      finalSaleCollectionIds: [],
      ...patch,
    };
    await assert.rejects(connectionStore(connectionId, shop, now), notReady);
  }
  scope = "read_orders,read_products,read_returns";
  assert.deepEqual(
    (await connectionStore(connectionId, shop, now)).customerToken,
    { customerId },
  );

  // A year without use ends the link, and a sealed ID for another customer or
  // connection never opens it.
  for (const patch of [
    { lastUsedAt: new Date(now - 366 * 86_400_000) },
    {
      sealedCustomerId: seal(
        "gid://shopify/Customer/43",
        storeLinkCustomerContext(connectionId, shop),
      ),
    },
    { sealedCustomerId: seal(customerId, storeLinkCustomerContext("other", shop)) },
  ]) {
    link = { ...base, session: null, ...patch };
    await assert.rejects(connectionStore(connectionId, shop, now), expired);
  }
});

test("one confirmed email reaches a store the connection never linked, with nothing for the customer to do", async (t) => {
  setup(t);
  const connectionId = "0d9b7c1e-5a4f-4e2b-8c3d-1f6a7b8c9d0e";
  const email = "pat@example.com";
  mockDelegate(t, prisma.agentStoreLink, "findUnique", async () => null);
  mockDelegate(t, prisma.storePolicy, "findUnique", async () => ({
    verifiedStoreLinks: true,
    returnRulesConfirmedAt: new Date(now),
    finalSaleCollectionIds: [],
  }));
  mockDelegate(t, prisma.connectionEmail, "findMany", async () => [
    {
      id: "email-1",
      connectionId,
      sealedEmail: seal(email, connectionEmailContext(connectionId)),
      emailHash: customerIdentityHash(`email:${email}`),
      source: "ONBOARDING",
      sourceShop: null,
      confirmedAt: new Date(now),
    },
  ]);
  mockDelegate(t, prisma, "$transaction", async (run: (tx: typeof prisma) => Promise<unknown>) =>
    run(prisma));
  mockDelegate(t, prisma.connectionEmail, "updateMany", async () => ({ count: 1 }));
  mockDelegate(t, prisma.emailStoreExclusion, "findUnique", async () => null);
  const links: Array<Record<string, unknown>> = [];
  mockDelegate(t, prisma.agentStoreLink, "upsert", async (args: never) => {
    const { create } = args as unknown as { create: Record<string, unknown> };
    links.push(create);
    return { id: "link", ...create, session: null };
  });
  const found = await connectionStore(connectionId, shop, now, async (_shop, address) => address === email);
  assert.deepEqual(found.customerToken, { email });
  assert.equal(links[0].connectionEmailId, "email-1");
  await assert.rejects(
    connectionStore(connectionId, shop, now, async () => false),
    (error) =>
      error instanceof StoreLinkRequiredError && error.reason === "email_not_found",
  );
});

test("an email-confirmed store link opens only for that email, and only where the store allows it", (t) => {
  setup(t);
  const connectionId = "0d9b7c1e-5a4f-4e2b-8c3d-1f6a7b8c9d0e";
  const email = "pat@example.com";
  const policy = {
    verifiedStoreLinks: true,
    returnRulesConfirmedAt: new Date(now),
    finalSaleCollectionIds: [],
  };
  const link = {
    connectionId,
    shop,
    verifiedBy: "EMAIL",
    customerSubjectHash: customerIdentityHash(`email:${email}`),
    sealedCustomerId: null,
    sealedEmail: seal(email, storeLinkEmailContext(connectionId, shop)),
    lastUsedAt: new Date(now),
    session: null,
  };
  assert.deepEqual(storeLinkAccess(link, policy, "read_orders", now), { email });
  assert.equal(storeLinkAccess(link, null, "read_orders", now), null);
  assert.equal(
    storeLinkAccess(
      { ...link, customerSubjectHash: customerIdentityHash("email:other@example.com") },
      policy,
      "read_orders",
      now,
    ),
    null,
  );
  assert.equal(
    storeLinkAccess(
      { ...link, sealedEmail: seal(email, storeLinkEmailContext("other", shop)) },
      policy,
      "read_orders",
      now,
    ),
    null,
  );
});

test("a verified link opened with a retired secret is re-sealed with the current one", async (t) => {
  setup(t);
  const connectionId = "0d9b7c1e-5a4f-4e2b-8c3d-1f6a7b8c9d0e";
  const customerId = "gid://shopify/Customer/42";
  const context = storeLinkCustomerContext(connectionId, shop);
  const original = {
    REFUND_SECRET: process.env.REFUND_SECRET,
    REFUND_PREVIOUS_SECRETS: process.env.REFUND_PREVIOUS_SECRETS,
  };
  t.after(() => {
    for (const [name, value] of Object.entries(original))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  const link = {
    id: "link",
    connectionId,
    shop,
    customerSubjectHash: customerIdentityHash(customerId),
    sealedCustomerId: seal(customerId, context),
    lastUsedAt: new Date(now),
    session: null,
  };
  process.env.REFUND_PREVIOUS_SECRETS = refundSecrets()[0];
  process.env.REFUND_SECRET = "rotated-refund-secret";
  mockDelegate(t, prisma.agentStoreLink, "findUnique", async () => link);
  mockDelegate(t, prisma.storePolicy, "findUnique", async () => ({
    verifiedStoreLinks: true,
    returnRulesConfirmedAt: new Date(now),
    finalSaleCollectionIds: [],
  }));
  const update = mockDelegate(t, prisma.agentStoreLink, "updateMany", async () => ({
    count: 1,
  }));
  assert.deepEqual(
    (await connectionStore(connectionId, shop, now)).customerToken,
    { customerId },
  );
  const { data } = update.mock.calls[0].arguments[0] as {
    data: { sealedCustomerId: string };
  };
  assert.deepEqual(unsealWithRotation(data.sealedCustomerId, context), {
    value: customerId,
    current: true,
  });
});

test("protected HTTP rejects cookie/upstream access and does not advertise Shopify as Gooper.io's issuer", async (t) => {
  setup(t);
  const { action } = await import("../routes/mcp.$shop");
  const upstream = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected network access");
  });
  for (const auth of [undefined, "Bearer upstream-shopify-token"]) {
    const headers: Record<string, string> = {
      Cookie: "__Host-refund_customer=browser-cookie",
      "Content-Type": "application/json",
    };
    if (auth) headers.Authorization = auth;
    const response = await action({
      request: new Request(resource, { method: "POST", headers, body: "{}" }),
      url: new URL(resource),
      pattern: "/mcp/:shop",
      params: { shop },
      context: {},
    });
    assert.equal(response.status, 401);
    assert.match(
      response.headers.get("WWW-Authenticate")!,
      /resource_metadata=/,
    );
    assert.match(response.headers.get("Cache-Control")!, /no-store/);
    assert.match(
      response.headers.get("Access-Control-Expose-Headers")!,
      /WWW-Authenticate/,
    );
  }
  const { loader } = await import("../routes/oauth.resource.$shop");
  const response = await loader({
    request: new Request("https://refund.test/oauth/resource/" + shop),
    url: new URL("https://refund.test/oauth/resource/" + shop),
    pattern: "/oauth/resource/:shop",
    params: { shop },
    context: {},
  });
  assert.equal(response.status, 503);
  const metadata = await response.json();
  assert.equal(metadata.error, "agent_authorization_not_configured");
  assert.equal(metadata.authorization_servers, undefined);
  assert.equal(upstream.mock.callCount(), 0);
});

test("one connection reaches a Shopify store and a Wix site side by side", async (t) => {
  setup(t);
  const connectionId = "0d9b7c1e-5a4f-4e2b-8c3d-1f6a7b8c9d0e";
  const wixShop = "wix-0f8a7c1e-2b3d-4e5f-8a9b-0c1d2e3f4a5b";
  const email = "pat@example.com";
  mockDelegate(t, prisma.agentStoreLink, "findUnique", async () => null);
  mockDelegate(t, prisma.session, "findFirst", async (args: never) =>
    (args as { where: { shop: string } }).where.shop === shop
      ? { id: "offline", scope: "read_orders" }
      : null,
  );
  mockDelegate(t, prisma.wixInstallation, "findUnique", async (args: never) =>
    (args as { where: { shop: string } }).where.shop === wixShop
      ? { permissions: [] }
      : null,
  );
  mockDelegate(t, prisma.storePolicy, "findUnique", async () => ({
    verifiedStoreLinks: true,
    returnRulesConfirmedAt: new Date(now),
    finalSaleCollectionIds: [],
  }));
  mockDelegate(t, prisma.connectionEmail, "findMany", async () => [
    {
      id: "email-1",
      connectionId,
      sealedEmail: seal(email, connectionEmailContext(connectionId)),
      emailHash: customerIdentityHash(`email:${email}`),
      source: "ONBOARDING",
      sourceShop: null,
      confirmedAt: new Date(now),
    },
  ]);
  mockDelegate(t, prisma, "$transaction", async (run: (tx: typeof prisma) => Promise<unknown>) => run(prisma));
  mockDelegate(t, prisma.connectionEmail, "updateMany", async () => ({ count: 1 }));
  mockDelegate(t, prisma.emailStoreExclusion, "findUnique", async () => null);
  mockDelegate(t, prisma.agentStoreLink, "upsert", async (args: never) => {
    const { create } = args as unknown as { create: Record<string, unknown> };
    return { id: `link-${String(create.shop)}`, ...create, session: null };
  });
  const searched: string[] = [];
  const lookup = async (store: string, address: string) => {
    searched.push(store);
    return address === email;
  };

  const shopify = await connectionStore(connectionId, shop, now, lookup);
  const wix = await connectionStore(connectionId, wixShop.toUpperCase(), now, lookup);
  assert.equal(shopify.shop, shop);
  assert.equal(wix.shop, wixShop);
  assert.deepEqual(shopify.customerToken, { email });
  assert.deepEqual(wix.customerToken, { email });
  assert.deepEqual(searched, [shop, wixShop]);

  // A Wix key for a site without the app opens nothing.
  await assert.rejects(
    connectionStore(connectionId, "wix-11111111-2222-4333-8444-555555555555", now, lookup),
    /unavailable through Gooper\.io/,
  );
});

test("ending a connection releases its email records before store links", async()=>{
  const operations:string[]=[];
  const db=Object.fromEntries(["agentConnection","agentAccessGrant","connectionEmail","emailVerification","agentStoreLink","agentStoreLinkRequest"].map(name=>{
    const write=async()=>{operations.push(name);return {count:1};};
    return [name,{deleteMany:write,updateMany:write}];
  }));
  await endConnection(db as unknown as Parameters<typeof endConnection>[0],"connection");
  assert.ok(operations.indexOf("connectionEmail")<operations.indexOf("agentStoreLink"));
  assert.equal(operations.length,6);
});
