import { addConnectionEmail } from "../app/services/connection-email.server";
import { maskEmail } from "../app/services/email-address.server";
import { reserveEmail } from "../app/services/email-send-window.server";
import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import express from "express";
import { createCookie } from "react-router";
import prisma from "../app/db.server";
import { createOAuthRouter } from "../server/oauth";
import { createAgentOAuthProvider } from "../app/services/agent-oauth-provider.server";
import {
  StoreLinkRequiredError,
  authorizeConnection,
  connectionStore,
  endConnection,
  listAgentGrants,
  listConnectionStores,
  pruneExpiredCustomerAccess,
  revokeAgentGrant,
  storeLinkCustomerContext,
} from "../app/services/agent-access.server";
import {
  customerIdentityHash,
  digest,
  randomToken,
  seal,
} from "../app/services/customer-security.server";
import { getAgentAuthorizationRequest } from "../app/services/agent-oauth-flow.server";
import { action as consentAction } from "../app/routes/agent.authorize.$requestId";
import { action as mcpAction } from "../app/routes/mcp.$shop";
import { action as connectorAction } from "../app/routes/mcp";
import { action as mcpStoresAction } from "../app/routes/mcp.stores";
import { action as connectEmailTapAction } from "../app/routes/verify.connect-email.$token";
import { consentTapCsrf } from "../app/services/consent-email.server";
import { linkStore } from "../app/services/email-verification.server";

const dbUrl = new URL(process.env.DATABASE_URL || "");
assert.ok(
  ["localhost", "127.0.0.1"].includes(dbUrl.hostname) &&
    dbUrl.pathname === "/refund_ci",
  "OAuth integration tests must use the isolated local refund_ci database",
);
process.env.SHOPIFY_APP_URL = "https://refund.test";
process.env.SHOPIFY_API_SECRET ||= "test-secret";
process.env.SHOPIFY_API_KEY ||= "test-key";

test("direct assistant OAuth works through SDK HTTP handlers and PostgreSQL", async (t) => {
  const qaLabel=`OAuth CI ${randomUUID().slice(0,8).replace(/[0-9]/g,d=>String.fromCharCode(103+Number(d)))}`;
  const shop = `oauth-ci-${randomUUID().slice(0, 8)}.myshopify.com`;
  const resource = `https://refund.test/mcp/${shop}`;
  const app = express();
  app.use(createOAuthRouter());
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const clientIds: string[] = [];
  const sessionRaw = randomToken();
  const customerCookie = (
    await createCookie("__Host-refund_customer").serialize(sessionRaw)
  ).split(";")[0];
  const sessionId = digest(sessionRaw);
  await prisma.session.create({
    data: {
      id: `offline_${shop}`,
      shop,
      state: "ci",
      isOnline: false,
      accessToken: "ci-only",
    },
  });
  await prisma.customerReturnSession.create({
    data: {
      id: sessionId,
      shop,
      csrfToken: randomToken(),
      customerSubjectHash: "test-customer",
      accessToken: seal("upstream-private-token", `${sessionId}:${shop}`),
      expiresAt: new Date(Date.now() + 4 * 3600_000),
    },
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await prisma.$transaction([
      prisma.customerReturnSession.deleteMany({ where: { shop } }),
      prisma.agentConnection.deleteMany({ where: { clientId: { in: clientIds } } }),
      prisma.agentOAuthRequest.deleteMany({ where: { clientId: { in: clientIds } } }),
      prisma.agentOAuthClient.deleteMany({ where: { id: { in: clientIds } } }),
      prisma.session.deleteMany({ where: { shop } }),
    ]);
    await prisma.$disconnect();
  });

  const post = (path: string, body: Record<string, string>) =>
    fetch(base + path, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body),
      redirect: "manual",
    });
  async function register(
    callback: string,
    method = "none",
    extra: Record<string, unknown> = {},
  ) {
    const response = await fetch(`${base}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Untrusted label",
        redirect_uris: [callback],
        token_endpoint_auth_method: method,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        ...extra,
      }),
    });
    const value = await response.json();
    if (value.client_id) clientIds.push(value.client_id);
    return { response, value };
  }
  const callback = "https://claude.ai/api/mcp/auth_callback";
  const { value: client, response: registration } = await register(callback);
  assert.equal(registration.status, 201);
  assert.equal(client.client_name, "Claude");

  async function start(
    scopes = "returns:read returns:quote returns:submit",
    overrides: Record<string, string> = {},
  ) {
    const verifier = randomToken();
    const query = new URLSearchParams({
      client_id: client.client_id,
      response_type: "code",
      redirect_uri: callback,
      resource,
      scope: scopes,
      code_challenge: digest(verifier),
      code_challenge_method: "S256",
      state: "host-state",
      ...overrides,
    });
    const response = await fetch(`${base}/authorize?${query}`, {
      redirect: "manual",
    });
    assert.equal(response.status, 302);
    const target = new URL(response.headers.get("Location")!);
    const rawId = target.pathname.split("/").at(-1)!;
    const flow = await prisma.agentOAuthRequest.findUniqueOrThrow({
      where: { id: digest(rawId) },
    });
    const cookie = response.headers.get("Set-Cookie")!.split(";")[0];
    return { verifier, rawId, flow, cookie, target };
  }
  type Flow = Awaited<ReturnType<typeof start>>;
  async function consent(
    flow: Flow,
    decision = "allow",
    options: {
      cookie?: string;
      csrf?: string;
      origin?: string;
      noCustomer?: boolean;
    } = {},
  ) {
    const url = `https://refund.test/agent/authorize/${flow.rawId}`;
    const cookie =
      options.cookie ??
      `${flow.cookie}${options.noCustomer ? "" : `; ${customerCookie}`}`;
    // Cancel answers with a redirect. Allow shows the last-step screen, which
    // continues to the same callback; answer with that redirect here.
    const result = await consentAction({
      request: new Request(url, {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: options.origin || "https://refund.test",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          decision,
          csrf: options.csrf ?? flow.flow.csrfToken,
        }),
      }),
      params: { requestId: flow.rawId },
      context: {},
      url: new URL(url),
      pattern: "/agent/authorize/:requestId",
    });
    if (result instanceof Response) return result;
    const { data, init } = result as unknown as {
      data: { connected: { assistant: string; continueUrl: string; settingsUrl: string } };
      init?: ResponseInit;
    };
    assert.equal(data.connected.assistant, "Claude");
    assert.equal(
      data.connected.settingsUrl,
      `https://claude.ai/customize/connectors/${client.client_id}`,
    );
    const response = new Headers(init?.headers);
    response.set("Location", data.connected.continueUrl);
    return new Response(null, { status: 302, headers: response });
  }
  const exchange = (
    flow: Flow,
    code: string,
    extra: Record<string, string> = {},
  ) =>
    post("/token", {
      client_id: client.client_id,
      grant_type: "authorization_code",
      code,
      code_verifier: flow.verifier,
      redirect_uri: callback,
      resource,
      ...extra,
    });
  const refresh = (refreshToken: string, extra: Record<string, string> = {}) =>
    post("/token", {
      client_id: client.client_id,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      resource,
      ...extra,
    });
  const responseStatus = (status: number) => (error: unknown) =>
    error instanceof Response && error.status === status;

  await t.test(
    "discovery advertises the implemented code, refresh, PKCE and DCR capabilities",
    async () => {
      const metadata = await (
        await fetch(`${base}/.well-known/oauth-authorization-server`)
      ).json();
      assert.equal(metadata.issuer, "https://refund.test");
      assert.equal(
        metadata.authorization_response_iss_parameter_supported,
        true,
      );
      assert.equal(metadata.client_id_metadata_document_supported, false);
      assert.deepEqual(metadata.grant_types_supported, [
        "authorization_code",
        "refresh_token",
      ]);
      assert.deepEqual(metadata.code_challenge_methods_supported, ["S256"]);
    },
  );
  await t.test(
    "both host callbacks register; arbitrary callbacks fail; clients survive provider restart",
    async () => {
      assert.equal(
        (
          await register(
            "https://chatgpt.com/connector_platform_oauth_redirect",
          )
        ).response.status,
        201,
      );
      const confidential = await register(
        "https://chatgpt.com/connector/oauth/test-callback",
        "client_secret_post",
      );
      assert.equal(confidential.response.status, 201);
      assert.ok(confidential.value.client_secret);
      const stored = await prisma.agentOAuthClient.findUniqueOrThrow({
        where: { id: confidential.value.client_id },
      });
      assert.ok(
        !stored.sealedInformation.includes(confidential.value.client_secret),
      );
      assert.equal(
        (
          await createAgentOAuthProvider().clientsStore.getClient(
            confidential.value.client_id,
          )
        )?.client_secret,
        confidential.value.client_secret,
      );
      for (const value of [
        "https://evil.test/callback",
        "https://claude.ai.evil.test/api/mcp/auth_callback",
        "https://claude.ai/api/mcp/auth_callback?next=evil",
        "http://localhost/callback",
      ]) {
        assert.equal((await register(value)).response.status, 400);
      }
    },
  );
  await t.test(
    "registration HTTP errors distinguish auth, grant and storage failures",
    async () => {
      const method = await register(callback, "client_secret_basic");
      assert.equal(method.response.status, 400);
      assert.equal(method.value.error, "invalid_client_metadata");
      assert.match(
        method.value.error_description,
        /\[registration_auth_method\]/,
      );
      const grant = await register(callback, "none", {
        grant_types: ["authorization_code", "client_credentials"],
      });
      assert.equal(grant.response.status, 400);
      assert.match(
        grant.value.error_description,
        /\[registration_grant_type\]/,
      );
      const originalCount = prisma.agentOAuthClient.count;
      Reflect.set(prisma.agentOAuthClient, "count", async () => {
        throw new Error("private-database-error");
      });
      try {
        const storage = await register(callback);
        assert.equal(storage.response.status, 500);
        assert.equal(storage.value.error, "server_error");
        assert.match(
          storage.value.error_description,
          /\[registration_storage\]/,
        );
        assert.ok(
          !JSON.stringify(storage.value).includes("private-database-error"),
        );
      } finally {
        Reflect.set(prisma.agentOAuthClient, "count", originalCount);
      }
    },
  );
  await t.test(
    "invalid authorization redirects include issuer, while unregistered redirects are not followed",
    async () => {
      const params = new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: callback,
        response_type: "code",
        code_challenge: digest(randomToken()),
        code_challenge_method: "plain",
        resource,
      });
      const failed = await fetch(`${base}/authorize?${params}`, {
        redirect: "manual",
      });
      const target = new URL(failed.headers.get("Location")!);
      assert.equal(target.searchParams.get("iss"), "https://refund.test");
      assert.equal(target.searchParams.get("error"), "invalid_request");
      params.set("redirect_uri", "https://evil.test/");
      const rejected = await fetch(`${base}/authorize?${params}`, {
        redirect: "manual",
      });
      assert.equal(rejected.status, 400);
      assert.equal(rejected.headers.get("Location"), null);
    },
  );
  await t.test(
    "consent rejects the wrong browser, CSRF and origin; denial issues no code",
    async () => {
      const flow = await start();
      await assert.rejects(
        consent(flow, "allow", {
          cookie: `__Host-refund_agent_flow=${randomToken()}`,
        }),
        responseStatus(400),
      );
      await assert.rejects(
        consent(flow, "allow", { csrf: "wrong" }),
        responseStatus(403),
      );
      await assert.rejects(
        consent(flow, "allow", { origin: "https://evil.test" }),
        responseStatus(403),
      );
      const denied = new URL(
        (await consent(flow, "deny", { noCustomer: true })).headers.get(
          "Location",
        )!,
      );
      assert.equal(denied.searchParams.get("error"), "access_denied");
      assert.equal(denied.searchParams.get("iss"), "https://refund.test");
      assert.equal(denied.searchParams.get("state"), "host-state");
      assert.equal(denied.searchParams.get("code"), null);
      assert.equal(
        await prisma.agentAccessGrant.count({ where: { clientId: client.client_id } }),
        0,
      );
    },
  );
  await t.test(
    "a store's own address connects every store; PKCE, resource and redirect mismatches fail before the code is used",
    async () => {
      const flow = await start("returns:read");
      // Addresses saved from store-specific setup pages open the same
      // connection to every Gooper.io store, with no merchant sign-in.
      assert.equal(flow.flow.shop, null);
      const approved = new URL(
        (await consent(flow, "allow", { noCustomer: true })).headers.get("Location")!,
      );
      const code = approved.searchParams.get("code")!;
      assert.equal(approved.searchParams.get("iss"), "https://refund.test");
      assert.equal(approved.searchParams.get("state"), "host-state");
      const invalidExchanges: Record<string, string>[] = [
        { code_verifier: randomToken() },
        { resource: "https://evil.test/mcp" },
        { resource: "https://refund.test/mcp/stores" },
        { redirect_uri: "https://evil.test/callback" },
        { client_id: clientIds[1] },
      ];
      for (const patch of invalidExchanges) {
        assert.equal((await exchange(flow, code, patch)).status, 400);
      }
      const result = await exchange(flow, code);
      assert.equal(result.status, 200);
      const tokens = await result.json();
      assert.equal(tokens.scope, "returns:read");
      assert.ok(tokens.expires_in > 0 && tokens.expires_in <= 3600);
      assert.match(tokens.refresh_token, /^rfr_[A-Za-z0-9_-]{43}$/);
      assert.ok(
        (await authorizeConnection(`Bearer ${tokens.access_token}`, "returns:read"))
          .connectionId,
      );
      const call = (body: Record<string, unknown>) =>
        mcpAction({
          request: new Request(resource, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              Authorization: `Bearer ${tokens.access_token}`,
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
          }),
          params: { shop },
          context: {},
          url: new URL(resource),
          pattern: "/mcp/:shop",
        });
      // The store's address serves the network tools, including submitting.
      const listed = await call({ method: "tools/list" });
      assert.equal(listed.status, 200);
      const names = ((await listed.json()).result.tools as Array<{ name: string }>).map(
        (tool) => tool.name,
      );
      for (const name of ["find_store", "link_store", "quote_return", "confirm_return"])
        assert.ok(names.includes(name), name);
      const forbidden = await call({
        method: "tools/call",
        params: {
          name: "confirm_return",
          arguments: { store: shop, customerConfirmed: true, quoteToken: "unused" },
        },
      });
      assert.equal(forbidden.status, 403);
      assert.match(
        forbidden.headers.get("WWW-Authenticate")!,
        /returns:submit/,
      );
      assert.equal((await exchange(flow, code)).status, 400);
      await assert.rejects(authorizeConnection(`Bearer ${tokens.access_token}`));
    },
  );
  await t.test("concurrent exchanges cannot mint two grants", async () => {
    const flow = await start("returns:read");
    const code = new URL(
      (await consent(flow)).headers.get("Location")!,
    ).searchParams.get("code")!;
    const results = await Promise.all([
      exchange(flow, code),
      exchange(flow, code),
    ]);
    assert.deepEqual(results.map((value) => value.status).sort(), [200, 400]);
    const issued = await prisma.agentOAuthRequest.findUniqueOrThrow({
      where: { id: flow.flow.id },
    });
    const grant = await prisma.agentAccessGrant.findUniqueOrThrow({
      where: { tokenHash: issued.grantHash! },
    });
    assert.ok(grant.revokedAt);
  });
  await t.test(
    "refresh tokens rotate, can narrow scopes, and only late replay revokes the rotated token family",
    async () => {
      const flow = await start();
      const code = new URL(
        (await consent(flow)).headers.get("Location")!,
      ).searchParams.get("code")!;
      const first = await (await exchange(flow, code)).json();
      assert.equal(
        (
          await refresh(first.refresh_token, {
            scope: "returns:read returns:quote returns:submit unknown",
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await refresh(first.refresh_token, {
            resource: "https://evil.test/mcp",
          })
        ).status,
        400,
      );
      const rotatedResponse = await refresh(first.refresh_token, {
        scope: "returns:read returns:quote",
      });
      assert.equal(rotatedResponse.status, 200);
      const rotated = await rotatedResponse.json();
      assert.match(rotated.access_token, /^rfa_[A-Za-z0-9_-]{43}$/);
      assert.match(rotated.refresh_token, /^rfr_[A-Za-z0-9_-]{43}$/);
      assert.notEqual(rotated.access_token, first.access_token);
      assert.notEqual(rotated.refresh_token, first.refresh_token);
      assert.equal(rotated.scope, "returns:read returns:quote");
      await assert.rejects(authorizeConnection(`Bearer ${first.access_token}`));
      await authorizeConnection(`Bearer ${rotated.access_token}`, "returns:quote");
      await assert.rejects(
        authorizeConnection(`Bearer ${rotated.access_token}`, "returns:submit"),
      );
      assert.equal((await refresh(first.refresh_token)).status, 400);
      await authorizeConnection(`Bearer ${rotated.access_token}`,"returns:read");
      await prisma.agentAccessGrant.update({where:{refreshTokenHash:digest(first.refresh_token)},data:{revokedAt:new Date(Date.now()-61_000)}});
      assert.equal((await refresh(first.refresh_token)).status,400);
      await assert.rejects(authorizeConnection(`Bearer ${rotated.access_token}`));
      assert.equal((await refresh(rotated.refresh_token)).status, 400);
    },
  );
  await t.test(
    "expired requests and codes, and revocation, fail closed",
    async () => {
      const expired = await start();
      await prisma.agentOAuthRequest.update({
        where: { id: expired.flow.id },
        data: { expiresAt: new Date(0) },
      });
      await assert.rejects(
        getAgentAuthorizationRequest(
          new Request(expired.target, { headers: { Cookie: expired.cookie } }),
          expired.rawId,
        ),
        responseStatus(400),
      );
      const flow = await start();
      const code = new URL(
        (await consent(flow)).headers.get("Location")!,
      ).searchParams.get("code")!;
      await prisma.agentOAuthRequest.update({
        where: { id: flow.flow.id },
        data: { codeExpiresAt: new Date(0) },
      });
      assert.equal((await exchange(flow, code)).status, 400);
      const next = await start();
      const nextCode = new URL(
        (await consent(next)).headers.get("Location")!,
      ).searchParams.get("code")!;
      const tokens = await (await exchange(next, nextCode)).json();
      assert.equal(
        (
          await post("/revoke", {
            client_id: client.client_id,
            token: tokens.refresh_token,
          })
        ).status,
        200,
      );
      await assert.rejects(authorizeConnection(`Bearer ${tokens.access_token}`));
      assert.equal(
        (
          await post("/token", {
            client_id: client.client_id,
            grant_type: "refresh_token",
            refresh_token: "unused",
          })
        ).status,
        400,
      );
    },
  );
  await t.test(
    "Muse registers, approves and exchanges a code through Meta's one callback",
    async () => {
      const museCallback = "https://agent.meta.ai/api/hatch/oauth/callback";
      const { value: muse, response } = await register(
        museCallback,
        "client_secret_post",
      );
      assert.equal(response.status, 201);
      assert.equal(muse.client_name, "Muse");
      const authorize = (redirectUri: string, verifier: string) =>
        fetch(
          `${base}/authorize?${new URLSearchParams({
            client_id: muse.client_id,
            response_type: "code",
            redirect_uri: redirectUri,
            resource,
            scope: "returns:read",
            code_challenge: digest(verifier),
            code_challenge_method: "S256",
            state: "muse-state",
          })}`,
          { redirect: "manual" },
        );
      // A Muse client can't borrow another assistant's callback.
      assert.equal((await authorize(callback, randomToken())).status, 400);
      const verifier = randomToken();
      const started = await authorize(museCallback, verifier);
      assert.equal(started.status, 302);
      const rawId = new URL(started.headers.get("Location")!).pathname
        .split("/")
        .at(-1)!;
      const flow = await prisma.agentOAuthRequest.findUniqueOrThrow({
        where: { id: digest(rawId) },
      });
      const url = `https://refund.test/agent/authorize/${rawId}`;
      const result = await consentAction({
        request: new Request(url, {
          method: "POST",
          headers: {
            Cookie: started.headers.get("Set-Cookie")!.split(";")[0],
            Origin: "https://refund.test",
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            decision: "allow",
            csrf: flow.csrfToken,
          }),
        }),
        params: { requestId: rawId },
        context: {},
        url: new URL(url),
        pattern: "/agent/authorize/:requestId",
      });
      const { data } = result as unknown as {
        data: {
          connected: {
            assistant: string;
            continueUrl: string;
            settingsUrl: string | null;
          };
        };
      };
      assert.equal(data.connected.assistant, "Muse");
      // Muse signs in from Meta's cloud browser, so there is no settings tab.
      assert.equal(data.connected.settingsUrl, null);
      const approved = new URL(data.connected.continueUrl);
      assert.equal(`${approved.origin}${approved.pathname}`, museCallback);
      assert.equal(approved.searchParams.get("iss"), "https://refund.test");
      assert.equal(approved.searchParams.get("state"), "muse-state");
      const exchanged = await post("/token", {
        client_id: muse.client_id,
        client_secret: muse.client_secret,
        grant_type: "authorization_code",
        code: approved.searchParams.get("code")!,
        code_verifier: verifier,
        redirect_uri: museCallback,
        resource,
      });
      assert.equal(exchanged.status, 200);
      const tokens = await exchanged.json();
      assert.equal(tokens.scope, "returns:read");
      assert.ok(
        (await authorizeConnection(`Bearer ${tokens.access_token}`, "returns:read"))
          .connectionId,
      );
    },
  );
  await t.test(
    "one all-stores connection links each store with that store's own sign-in",
    async (ctx) => {
      const allStores = "https://refund.test/mcp/stores";
      await prisma.merchantDirectory.create({
        data: {
          shop,
          primaryDomain: `${shop.split(".")[0]}.example.test`,
          name: `${qaLabel} Store`,
        },
      });
      const linkRaw = randomToken();
      const linkSessionId = digest(linkRaw);
      const linkedCustomerId = "gid://shopify/Customer/777";
      await prisma.customerReturnSession.create({
        data: {
          id: linkSessionId,
          shop,
          csrfToken: randomToken(),
          customerSubjectHash: customerIdentityHash(linkedCustomerId),
          accessToken: seal("linked-private-token", `${linkSessionId}:${shop}`),
          expiresAt: new Date(Date.now() + 4 * 3600_000),
        },
      });
      ctx.after(async () => {
        await prisma.$transaction([
          prisma.agentConnection.deleteMany({
            where: { clientId: client.client_id },
          }),
          prisma.agentOAuthRequest.deleteMany({
            where: { resource: allStores, clientId: client.client_id },
          }),
          prisma.merchantDirectory.deleteMany({ where: { shop } }),
          prisma.storePolicy.deleteMany({ where: { shop } }),
        ]);
      });

      // Approving the connection needs no store sign-in and reaches no store,
      // but first the customer confirms the email they shop with.
      const savedEmailEnv = {
        RESEND_API_KEY: process.env.RESEND_API_KEY,
        REFUND_EMAIL_FROM: process.env.REFUND_EMAIL_FROM,
      };
      process.env.RESEND_API_KEY = "re_ci";
      process.env.REFUND_EMAIL_FROM = "Refund <returns@refund.test>";
      ctx.after(() => {
        for (const [name, value] of Object.entries(savedEmailEnv))
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
      });
      const realFetch = globalThis.fetch.bind(globalThis);
      const emails: Array<{ to: string[]; subject: string; text: string; html: string }> = [];
      const resend = ctx.mock.method(
        globalThis,
        "fetch",
        async (input: string | URL | Request, init?: RequestInit) => {
          if (String(input) === "https://api.resend.com/emails") {
            if(refuseOnce){refuseOnce=false;return new Response(null,{status:422});}
            emails.push(JSON.parse(String(init?.body)));
            return Response.json({ id: "ci" });
          }
          assert.equal(new URL(input instanceof Request ? input.url : input).origin, base);
          return realFetch(input, init);
        },
      );
      let refuseOnce=false;
      const emailStep = async (flow: Flow, body: Record<string, string>) => {
        const url = `https://refund.test/agent/authorize/${flow.rawId}`;
        const result = await consentAction({
          request: new Request(url, {
            method: "POST",
            headers: {
              Cookie: flow.cookie,
              Origin: "https://refund.test",
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({ csrf: flow.flow.csrfToken, ...body }),
          }),
          params: { requestId: flow.rawId },
          context: {},
          url: new URL(url),
          pattern: "/agent/authorize/:requestId",
        });
        return (result as unknown as { data: { ok: boolean; message: string } }).data;
      };
      const pendingCheck = (flow: Flow) =>
        prisma.consentEmailCheck.findFirstOrThrow({
          where: { requestId: flow.flow.id, status: "PENDING" },
          orderBy: { createdAt: "desc" },
        });
      const confirmByCode = async (flow: Flow, address: string) => {
        assert.equal((await emailStep(flow, { intent: "send", email: address })).ok, true);
        const code = emails.at(-1)!.subject.slice(0, 6);
        const check = await pendingCheck(flow);
        const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, "0");
        assert.equal(
          (await emailStep(flow, { intent: "verify", checkId: check.id, code: wrong })).ok,
          false,
        );
        assert.equal(
          (await emailStep(flow, { intent: "verify", checkId: check.id, code })).ok,
          true,
        );
      };

      await ctx.test("reviewer email code on /mcp is single-use and bound to the consent request", async () => {
        const endpoint = "https://refund.test/mcp";
        const address = `reviewer-${randomUUID()}@example.test`;
        const reviewer = await start("returns:read", { resource: endpoint });
        const other = await start("returns:read", { resource: endpoint });
        const before = emails.length;
        assert.equal((await emailStep(reviewer,{intent:"send",email:"test@Gooper.io"})).ok,false);
        refuseOnce=true;
        assert.equal((await emailStep(reviewer,{intent:"send",email:address})).ok,false);
        assert.equal(await prisma.consentEmailCheck.count({where:{requestId:reviewer.flow.id}}),0);
        assert.ok((await emailStep(reviewer, { intent: "send", email: address })).ok);
        assert.equal(emails.length, before + 1);
        const mail = emails[before];
        assert.deepEqual(mail.to, [address]);
        const code = /^(\d{6}) is your Gooper\.io code$/.exec(mail.subject)?.[1];
        assert.ok(code && mail.text.includes(code) && mail.html.includes(code));
        const check = await pendingCheck(reviewer);
        const verify = { intent: "verify", checkId: check.id, code };
        assert.equal((await emailStep(other, verify)).ok, false);
        await assert.rejects(consent(reviewer, "allow", { noCustomer: true }), responseStatus(400));
        assert.ok((await emailStep(reviewer, verify)).ok);
        assert.equal((await emailStep(reviewer, verify)).ok, false);
        const approved = await consent(reviewer, "allow", { noCustomer: true });
        const authCode = new URL(approved.headers.get("Location")!).searchParams.get("code")!;
        const exchanged = await exchange(reviewer, authCode, { resource: endpoint });
        assert.equal(exchanged.status, 200);
        assert.equal((await exchanged.json()).scope, "returns:read");
        assert.equal(await prisma.consentEmailCheck.count({ where: { requestId: reviewer.flow.id } }), 0);
        await consent(other, "deny", { noCustomer: true });
      });

      await ctx.test(
        "definite refusals release the address and retain the connection budget",
        async () => {
          const source = { connectionId: randomUUID(), shop };
          const now = Date.now();
          const address = randomUUID() + "@example.test";
          for (let i = 0; i < 10; i++) {
            const release = await reserveEmail(address, source, now + i);
            assert.ok(typeof release === "function");
            await release();
          }
          assert.equal(await reserveEmail(address, source, now + 10), "limit");
          assert.equal(
            typeof (await reserveEmail(
              address,
              { shop, connectionId: randomUUID() },
              now + 11,
            )),
            "function",
          );
        },
      );

      await ctx.test("parallel sends share a mailbox budget and only five guesses reach comparison",async()=>{
        const parallel=await start("returns:read",{resource:allStores});
        const inbox=`race-${randomUUID()}`;
        const before=emails.length;
        const sends=await Promise.all(Array.from({length:8},(_,index)=>emailStep(parallel,{intent:"send",email:`${inbox}+${index}@example.com`})));
        assert.equal(sends.filter(s=>s.ok).length,1);
        assert.equal(emails.length,before+1);
        const check=await pendingCheck(parallel);
        const code=emails.at(-1)!.subject.slice(0,6);
        const wrong=code==="000000"?"000001":"000000";
        const attempts=await Promise.all(Array.from({length:20},()=>emailStep(parallel,{intent:"verify",checkId:check.id,code:wrong})));
        assert.ok(attempts.every(a=>!a.ok));
        const exhausted=await prisma.consentEmailCheck.findUniqueOrThrow({where:{id:check.id}});
        assert.equal(exhausted.attempts,5);
        assert.equal(exhausted.status,"CANCELLED");
        assert.equal((await emailStep(parallel,{intent:"verify",checkId:check.id,code})).ok,false);
        await consent(parallel,"deny",{noCustomer:true});
      });
      const flow = await start("returns:read returns:quote", {
        resource: allStores,
      });
      assert.equal(flow.flow.shop, null);
      await assert.rejects(
        consent(flow, "allow", { noCustomer: true }),
        responseStatus(400),
      );
      const runId=randomToken().slice(0,10).toLowerCase();
      await confirmByCode(flow, `Pat-${runId}@Example.com`);
      // A second email, confirmed on another device with the number shown on
      // the page. Asking for another code straight away waits a moment.
      assert.equal(
        (await emailStep(flow, { intent: "send", email: `second-${runId}@example.com` })).ok,
        true,
      );
      const tapCheck = await pendingCheck(flow);
      assert.match(
        (await emailStep(flow, { intent: "resend", checkId: tapCheck.id })).message,
        /just sent/,
      );
      const tapToken = emails.at(-1)!.text.match(/\/verify\/connect-email\/([\w-]{43})/)![1];
      const tapUrl = `https://refund.test/verify/connect-email/${tapToken}`;
      const tapped = await connectEmailTapAction({
        request: new Request(tapUrl, {
          method: "POST",
          headers: {
            Origin: "https://refund.test",
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            csrf: consentTapCsrf(tapCheck.id),
            choice: String(tapCheck.matchNumber),
          }),
        }),
        params: { token: tapToken },
        context: {},
        url: new URL(tapUrl),
        pattern: "/verify/connect-email/:token",
      });
      assert.match(tapped.headers.get("Location")!, /outcome=confirmed/);
      const approved = await consent(flow, "allow", { noCustomer: true });
      const connectionCookie = approved.headers
        .get("Set-Cookie")!
        .split(";")[0];
      assert.match(connectionCookie, /^__Host-refund_connection=/);
      const code = new URL(approved.headers.get("Location")!).searchParams.get(
        "code",
      )!;
      assert.equal(
        (await exchange(flow, code, { resource: resource })).status,
        400,
      );
      const flow2 = await start("returns:read returns:quote", {
        resource: allStores,
      });
      const secondAddress=`pat2-${runId}@example.com`;
      await confirmByCode(flow2, secondAddress);
      const code2 = new URL(
        (
          await consent(flow2, "allow", {
            cookie: `${flow2.cookie}; ${connectionCookie}`,
          })
        ).headers.get("Location")!,
      ).searchParams.get("code")!;
      const tokenResponse = await exchange(flow2, code2, {
        resource: allStores,
      });
      assert.equal(tokenResponse.status, 200);
      const tokens = await tokenResponse.json();
      assert.match(tokens.refresh_token, /^rfr_/);
      const { connectionId } = await authorizeConnection(
        `Bearer ${tokens.access_token}`,
        "returns:quote",
      );
      // Emails confirmed on the consent page belong to the connection,
      // encrypted, and the codes are cleared.
      const confirmedEmails = await prisma.connectionEmail.findMany({
        where: { connectionId },
      });
      assert.deepEqual(
        confirmedEmails.map((row) => row.source),
        ["ONBOARDING"],
      );
      assert.ok(!confirmedEmails[0].sealedEmail.includes(secondAddress));
      assert.equal(
        await prisma.consentEmailCheck.count({ where: { requestId: flow2.flow.id } }),
        0,
      );
      const firstConnection = (
        await prisma.agentOAuthRequest.findUniqueOrThrow({ where: { id: flow.flow.id } })
      ).connectionId!;
      assert.equal(
        await prisma.connectionEmail.count({ where: { connectionId: firstConnection } }),
        2,
      );
      // Reusing this browser's connection cookie binds both connections to it.
      const connections = await prisma.agentConnection.findMany({
        where: { id: { in: [firstConnection, connectionId] } },
      });
      assert.equal(connections.length, 2);
      assert.equal(new Set(connections.map((value) => value.browserHash)).size, 1);

      const callTool = (
        authorization: string,
        name: string,
        args: Record<string, unknown>,
      ) =>
        mcpStoresAction({
          request: new Request(allStores, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              Authorization: authorization,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name, arguments: args },
            }),
          }),
          params: {},
          context: {},
          url: new URL(allStores),
          pattern: "/mcp/stores",
        });
      assert.equal(
        (await callTool(`Bearer rfa_${randomToken()}`, "get_return_session", { store: shop }))
          .status,
        401,
      );
      assert.equal(
        (
          await callTool(`Bearer ${tokens.access_token}`, "confirm_return", {
            store: shop,
            quoteToken: "unused",
            customerConfirmed: true,
          })
        ).status,
        403,
      );
      const unlinked = await callTool(
        `Bearer ${tokens.access_token}`,
        "get_return_session",
        { store: shop },
      );
      assert.equal(unlinked.status, 200);
      const unlinkedBody = await unlinked.json();
      assert.equal(unlinkedBody.result.structuredContent.linkRequired, true);
      // Stores link only by email, and this store hasn't saved return rules yet.
      assert.equal(unlinkedBody.result.structuredContent.reason, "store_not_ready");
      assert.equal(unlinkedBody.result.structuredContent.nextTool, null);

      await ctx.test("Claude /mcp: opt out, clarify a near match, then quote only after exact selection", async (qa) => {
        const endpoint = "https://refund.test/mcp";
        const scopes = "returns:read returns:quote";
        const login = await start(scopes, { resource: endpoint });
        const email = `buyer-${randomUUID()}@example.test`;
        await confirmByCode(login, email);
        const approval = await consent(login, "allow", { noCustomer: true });
        const code = new URL(approval.headers.get("Location")!).searchParams.get("code")!;
        const exchanged = await exchange(login, code, { resource: endpoint });
        assert.equal(exchanged.status, 200);
        const grant = await exchanged.json();
        assert.equal(grant.scope, scopes);
        const bearer = `Bearer ${grant.access_token}`;
        const { connectionId: qaId } = await authorizeConnection(bearer, "returns:read");
        const body = async (name: string, args: Record<string, unknown>,expectInvalid=false) => {
          const response = await connectorAction({
            request: new Request(endpoint, {
              method: "POST",
              headers: {
                Authorization: bearer,
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
              },
              body: JSON.stringify({
                jsonrpc: "2.0", id: 1, method: "tools/call",
                params: { name, arguments: args },
              }),
            }),
            params: {}, context: {}, url: new URL(endpoint), pattern: "/mcp",
          });
          assert.equal(response.status, 200);
          const { result } = await response.json();
          if(expectInvalid){
            assert.equal(result.isError,true);
            assert.doesNotMatch(result.content[0].text,/Zod|unrecognized_keys|invalid_type|pattern|Input validation error/);
            return result;
          }
          assert.notEqual(result.isError, true, result.content[0].text);
          return result.structuredContent ?? JSON.parse(result.content[0].text);
        };
        await prisma.storePolicy.create({
          data: {
            shop, returnRulesConfirmedAt: new Date(), verifiedStoreLinks: true,
            automaticRefundsEnabled: true, currencyCode: "CAD",
          },
        });
        qa.after(async () => {
          await prisma.$transaction([
            prisma.agentStoreLink.deleteMany({ where: { shop, connectionId: qaId } }),
            prisma.storePolicy.deleteMany({ where: { shop } }),
            prisma.returnDraft.deleteMany({ where: { shop } }),
            prisma.personalDataAccess.deleteMany({ where: { shop } }),
          ]);
        });

        // No live upstream. Permit only the four read-only Shopify operations
        // needed for ownership, item availability and the estimate.
        let scenario = "empty";
        let annCount = 1;
        const second = "ann-" + email;
        const product = "Lamp";
        const order = { id: "gid://shopify/Order/1", name: "#1001", email };
        const line = { id: "gid://shopify/LineItem/1" };
        const money = (amount: string) => ({ amount, currencyCode: "CAD" });
        const bag = (amount: string) => ({ presentmentMoney: money(amount), shopMoney: money(amount) });
        const operations: string[] = [];
        qa.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
          const req = new Request(input, init);
          assert.equal(new URL(req.url).hostname, shop);
          const { query, variables } = await req.json();
          const operation = query.match(/\bquery\s+(\w+)/)?.[1];
          operations.push(operation);
          assert.doesNotMatch(query, /\bmutation\b/);
          const data = (payload: unknown) => Response.json({ data: payload });
          if (operation === "OrdersForEmailCheck" || operation === "VerifiedCustomerOrders") {
            if (variables.query === 'email:"' + second + '"') {
              if (["empty", "repeat", "twin", "units"].includes(scenario)) return data({ orders: { nodes: [] } });
              if (scenario === "unavailable")
                return new Response(null, { status: 503 });
              const nodes = Array.from({ length: annCount }, (_, i) => ({
                id:
                  scenario === "duplicate"
                    ? order.id
                    : "gid://shopify/Order/" + (20 + i),
                name: "#" + (1020 + i),
                email: second,
                processedAt: new Date(
                  Date.now() -
                    (scenario === "expired" ? 45 : 1 + i) * 86_400_000,
                ).toISOString(),
                customer: null,
                lineItems: {
                  nodes: [
                    {
                      id: "gid://shopify/LineItem/" + (20 + i),
                      title:
                        scenario === "longer" ? product + " Blue" : product,
                      discountedTotalSet: bag("32.00"),
                    },
                  ],
                },
              }));
              return data({ orders: { nodes } });
            }
            assert.equal(variables.query, `email:"${email}"`);
            return data({ orders: { nodes: [
              { ...order, processedAt: new Date().toISOString(), customer: null,
                lineItems: { nodes: [
                  { ...line, title: product, discountedTotalSet: bag("35.00"), quantity: scenario === "units" ? 3 : 1 },
                  ...(scenario === "twin" ? [{ id: "gid://shopify/LineItem/9", title: product, discountedTotalSet: bag("35.00") }] : []),
                ] } },
              ...(scenario === "repeat" ? [{
                ...order, id: "gid://shopify/Order/9", name: "#1009",
                processedAt: new Date().toISOString(), customer: null,
                lineItems: { nodes: [{ id: "gid://shopify/LineItem/9", title: product, discountedTotalSet: bag("35.00") }] },
              }] : []),
              { id: "gid://shopify/Order/2", email: "another@example.test" },
            ] } });
          }
          if (operation === "VerifiedReturnableFulfillments") {
            const entries = Object.entries(variables as Record<string, string>);
            return data(
              Object.fromEntries(
                entries.map(([key, id]) => {
                  const number = id.split("/").pop();
                  if (number === "9" || (scenario === "returned" && number === "20"))
                    return [key, { nodes: [] }];
                  const item = {
                    quantity: scenario === "units" ? 2 : 1,
                    fulfillmentLineItem: {
                      id: "gid://shopify/FulfillmentLineItem/" + number,
                      lineItem: { id: "gid://shopify/LineItem/" + number },
                    },
                  };
                  return [
                    key,
                    {
                      nodes: [
                        { returnableFulfillmentLineItems: { nodes: [item] } },
                      ],
                    },
                  ];
                }),
              ),
            );
          }
          if (query.includes("OriginalPaymentEligibility")) {
            const payment = { order: { totalOutstandingSet: { presentmentMoney: { amount: "0.00", currencyCode: "CAD" } },
            refundDiscrepancySet: { presentmentMoney: { amount: "0.00", currencyCode: "CAD" } },
            transactions: [{
              kind: "SALE", status: "SUCCESS", gateway: "card", manualPaymentGateway: false,
              amountSet: { presentmentMoney: { amount: "1000.00", currencyCode: "CAD" } },
            }] } };
            return data(payment);
          }
          assert.equal(operation, "VerifiedReturnCalculation");
          assert.equal(variables.input.orderId, order.id);
          return data({ returnCalculate: {
            returnLineItems: [{ quantity: 1, fulfillmentLineItem: { lineItem: line },
              subtotalSet: bag("35.00"), totalTaxSet: bag("0.00"), restockingFee: null }],
            returnShippingFee: null,
          } });
        });

        const manual = await body("find_store", { merchant: shop, manualReview: true });
        assert.equal(manual.manualReviewUrl, `https://refund.test/manual-return/${shop}`);
        assert.equal(manual.manualReviewUrlPurpose, "instructions_only");
        assert.equal(manual.submissionAvailable, false);
        assert.match(manual.nextStep, /receipt or order confirmation.*no form.*cannot submit/);
        assert.equal(manual.merchantContacted, false);
        assert.equal(manual.returnSubmitted, false);
        assert.equal(manual.refundSubmitted, false);
        await body("quote_return",{store:shop,returning:[{product,qty:2}]},true);
        await body("quote_return",{store:shop,returning:[{product}],qty:2},true);
        const suggestion = await body("find_store", { merchant: qaLabel });
        assert.equal(suggestion.selectionRequired, true);
        assert.match(suggestion.question, /Did you mean OAuth CI .* Store/);
        assert.deepEqual(operations, []);
        assert.equal(await prisma.agentStoreLink.count({ where: { connectionId: qaId } }), 0);
        assert.equal(await prisma.returnDraft.count({ where: { shop } }), 0);

        await prisma.merchantDirectory.update({
          where: { shop },
          data: { name: "Studio.co" },
        });
        for (const [tool, args] of [
          ["find_store", { merchant: "Studio.co" }],
          ["link_store", { merchant: "Studio.co" }],
          ["quote_return", { store: "Studio.co", returning: [{ product }] }],
        ] as const) {
          const choice = await body(tool, args);
          assert.equal(choice.selectionRequired, true, tool);
          assert.equal(choice.status, "confirm_merchant");
        }
        assert.equal(
          await prisma.agentStoreLink.count({ where: { connectionId: qaId } }),
          0,
        );
        assert.deepEqual(operations, []);
        await prisma.merchantDirectory.update({
          where: { shop },
          data: { name: qaLabel + " Store" },
        });

        // A separate affirmative automated request selects the exact store.
        await addConnectionEmail(prisma, qaId, second, "CHAT", shop);
        const found = await body("find_returnable_items", { store: shop, query: product });
        assert.equal(found.selectionRequired, false);
        assert.deepEqual(found.orders.map((entry: { orderName: string }) => entry.orderName), [order.name]);
        await prisma.merchantDirectory.update({where:{shop},data:{discoveryPublished:false}});
        for(const merchant of [shop,`${qaLabel} Store`]){
          const known=await body("find_store",{merchant});
          assert.equal(known.status,"matched");
          assert.equal(known.merchants[0].shop,shop);
          assert.equal(known.merchants[0].returnPage,null);
        }
        const quote = await body("quote_return", { store: shop, returning: [{ product, order: "#1001" }] });
        assert.equal(quote.orderName, order.name);
        assert.equal(quote.items[0].title, product);
        assert.deepEqual(quote.expectedRefund, money("35.00"));
        assert.equal(quote.needsConfirmation, true);
        assert.ok(quote.quoteId);
        assert.equal(quote.quoteToken, undefined);
        assert.equal(operations.filter((op) => op === "VerifiedReturnCalculation").length, 1);
        for (const mode of ["returned", "expired", "longer"]) {
          scenario = mode;
          const search = await body("find_returnable_items", {
            store: shop,
            query: product,
          });
          assert.equal(search.selectionRequired, true, mode);
          assert.match(search.question, /Whose purchase/);
          const paused = await body(
            "quote_return",
            { store: shop, returning: [{ product }] },
            true,
          );
          assert.match(paused.content[0].text, /Whose purchase/);
          assert.doesNotMatch(paused.content[0].text, /buyer-|ann-/);
        }
        assert.equal(
          operations.filter((op) => op === "VerifiedReturnCalculation").length,
          1,
        );
        for (const [mode, count] of [
          ["returned", 2],
          ["available", 2],
          ["available", 5],
          ["available", 6],
        ] as const) {
          await qa.test(
            "shared Lamp search with " + count + " orders, newest " + mode,
            async () => {
              scenario = mode;
              annCount = count;
              const search = await body("find_returnable_items", {
                store: shop,
                query: product,
              });
              const paused = await body(
                "quote_return",
                { store: shop, returning: [{ product }] },
                true,
              );
              assert.equal(search.selectionRequired, true);
              for (const message of [search.question, paused.content[0].text]) {
                const buyers = message.split(";");
                const ann = buyers.find((s: string) =>
                  s.includes(maskEmail(second)),
                );
                const bob = buyers.find((s: string) =>
                  s.includes(maskEmail(email)),
                );
                assert.deepEqual(
                  ann?.match(/#\d+/g),
                  mode === "returned"
                    ? ["#1021", "#1020"]
                    : ["#1020", "#1021", "#1022", "#1023", "#1024"].slice(0, count),
                );
                assert.equal(ann.includes("and more"), count > 5);
                assert.deepEqual(bob?.match(/#\d+/g), ["#1001"]);
                assert.ok(!bob.includes("and more"));
              }
            },
          );
        }
        assert.equal(
          operations.filter((op) => op === "VerifiedReturnCalculation").length,
          1,
        );
        annCount = 1;
        scenario = "longer";
        const chosen = await body("quote_return", {
          store: shop,
          returning: [{ product, order: "#1001" }],
        });
        assert.equal(chosen.orderName, order.name);
        assert.ok(chosen.nextStep.includes(chosen.purchasedWith));
        scenario = "duplicate";
        const same = await body("find_returnable_items", {
          store: shop,
          query: product,
        });
        assert.equal(same.orders.length, 1);
        assert.equal(same.selectionRequired, false);
        scenario = "unavailable";
        const unresolved = await body(
          "quote_return",
          { store: shop, returning: [{ product }] },
          true,
        );
        assert.match(unresolved.content[0].text, /could not be checked/);
        const explicit = await body("quote_return", {
          store: shop,
          returning: [{ product, order: "#1001" }],
        });
        assert.equal(explicit.orderName, order.name);
        assert.equal(explicit.emailsNotChecked.length, 1);
        for (const mode of ["repeat", "twin"]) {
          await qa.test("a restart asks before another purchase: " + mode, async () => {
            scenario = mode;
            const before = operations.filter(op => op === "VerifiedReturnCalculation").length;
            const args = { store: shop, returning: [{ product }] };
            const restart = await body("quote_return", args, true);
            assert.match(restart.content[0].text, /earlier return/);
            const result = await body("find_returnable_items", { store: shop, query: product });
            assert.equal(result.selectionRequired, true);
            assert.match(result.question, /earlier return/);
            assert.match(result.question, /#1001/);
            assert.match(result.question, mode === "repeat" ? /#1009/ : /the other/);
            const afterSearch = await body("quote_return", mode === "repeat" ? args : {
              store: shop, returning: [{ product, order: "#1001" }],
            }, true);
            assert.match(afterSearch.content[0].text, /earlier return/);
            assert.equal(operations.filter(op => op === "VerifiedReturnCalculation").length, before);
          });
        }
        await qa.test("after returning one of three units the next quote explicitly warns", async () => {
          scenario = "units";
          const previous = await prisma.agentReturn.create({ data: {
            shop, customerSubjectHash: "synthetic", orderId: order.id, orderName: order.name,
            idempotencyKey: randomUUID(), requestedLineItems: [{ lineItemId: line.id, quantity: 1 }],
            refundId: "gid://shopify/Refund/9", refundStatus: "SUCCESS", status: "REFUND_RECORDED",
            amount: "35.00", currencyCode: "CAD",
          } });
          try {
            const result = await body("quote_return", { store: shop, returning: [{ product }] });
            assert.match(result.nextStep, /already issued.*Lamp.*#1001.*another one/);
            assert.equal(result.needsConfirmation, true);
          } finally {
            await prisma.agentReturn.delete({ where: { id: previous.id } });
          }
        });
        assert.equal(await prisma.agentReturn.count({ where: { shop } }), 0);
      });

      // A store linked by Shopify sign-in before linking went email-only keeps
      // working while that sign-in lasts.
      await prisma.agentStoreLink.create({
        data: {
          connectionId,
          shop,
          customerSubjectHash: customerIdentityHash(linkedCustomerId),
          sealedCustomerId: seal(
            linkedCustomerId,
            storeLinkCustomerContext(connectionId, shop),
          ),
          sessionId: linkSessionId,
        },
      });
      resend.mock.restore();

      assert.equal(
        (await connectionStore(connectionId, shop)).customerToken,
        "linked-private-token",
      );
      assert.deepEqual(
        (await listConnectionStores(connectionId)).map((value) => [
          value.shop,
          value.name,
          value.active,
        ]),
        [[shop, `${qaLabel} Store`, true]],
      );
      assert.equal((await linkStore(connectionId, shop)).status, "already_linked");

      const refreshed = await post("/token", {
        client_id: client.client_id,
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        resource: allStores,
      });
      assert.equal(refreshed.status, 200);
      const next = await refreshed.json();
      await authorizeConnection(`Bearer ${next.access_token}`);
      await assert.rejects(authorizeConnection(`Bearer ${tokens.access_token}`));

      // After the Shopify session ends, the link keeps working only where the
      // store has confirmed its return rules and allows it.
      await prisma.customerReturnSession.update({
        where: { id: linkSessionId },
        data: { expiresAt: new Date(Date.now() - 1_000) },
      });
      await assert.rejects(
        connectionStore(connectionId, shop),
        StoreLinkRequiredError,
      );
      await prisma.storePolicy.create({
        data: { shop, returnRulesConfirmedAt: new Date() },
      });
      assert.deepEqual((await connectionStore(connectionId, shop)).customerToken, {
        customerId: linkedCustomerId,
      });
      assert.equal(
        (await listConnectionStores(connectionId))[0].staysLinkedWithoutSignIn,
        true,
      );
      await prisma.storePolicy.update({
        where: { shop },
        data: { verifiedStoreLinks: false },
      });
      await assert.rejects(
        connectionStore(connectionId, shop),
        StoreLinkRequiredError,
      );

      // The customer removes the link from that store's return portal.
      const listed = (await listAgentGrants(linkSessionId)).find((value) =>
        value.name.includes("all-stores connection"),
      );
      assert.ok(listed);
      const emailCount=await prisma.connectionEmail.count({where:{connectionId}});
      // A concurrent insert referencing the connection holds KEY SHARE until commit.
      // Disconnect must still be able to serialize changes to its non-key fields.
      await prisma.$transaction(async tx => {
        await tx.$executeRaw`SELECT "id" FROM "AgentConnection" WHERE "id"=${connectionId} FOR KEY SHARE`;
        assert.equal((await revokeAgentGrant(listed.id, linkSessionId)).count, 1);
      });
      assert.equal(await prisma.emailStoreExclusion.count({where:{shop,connectionEmail:{connectionId}}}),emailCount);
      await assert.rejects(
        connectionStore(connectionId, shop),
        StoreLinkRequiredError,
      );

      // Removing Gooper.io from the assistant revokes its token, which ends the
      // whole connection and deletes everything it still held.
      assert.equal(
        (
          await post("/revoke", {
            client_id: client.client_id,
            token: next.refresh_token,
          })
        ).status,
        200,
      );
      await assert.rejects(authorizeConnection(`Bearer ${next.access_token}`));
      assert.ok(
        (
          await prisma.agentConnection.findUniqueOrThrow({
            where: { id: connectionId },
          })
        ).revokedAt,
      );
      assert.equal(await prisma.connectionEmail.count({ where: { connectionId } }), 0);

      // Maintenance deletes a link unused for a year and an ended connection,
      // and keeps a connection that is still in use.
      const inUse = await prisma.agentConnection.create({
        data: {
          clientId: client.client_id,
          scopes: ["returns:read"],
          browserHash: "ci",
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });
      await prisma.agentStoreLink.create({
        data: {
          connectionId: inUse.id,
          shop,
          customerSubjectHash: "idle-customer",
          lastUsedAt: new Date(Date.now() - 366 * 86_400_000),
        },
      });
      const ended = await prisma.agentConnection.create({
        data: {
          clientId: client.client_id,
          scopes: ["returns:read"],
          browserHash: "ci",
          expiresAt: new Date(Date.now() - 1_000),
        },
      });
      await pruneExpiredCustomerAccess();
      assert.equal(
        await prisma.agentStoreLink.count({ where: { connectionId: inUse.id } }),
        0,
      );
      assert.ok(
        await prisma.agentConnection.findUnique({ where: { id: inUse.id } }),
      );
      assert.equal(
        await prisma.agentConnection.findUnique({ where: { id: ended.id } }),
        null,
      );
    },
  );
  assert.equal(await prisma.agentReturn.count({ where: { shop } }), 0);
});

test("cleanup and disconnecting leave everyone else's access and history alone", async (t) => {
  const run = randomUUID();
  const shop = `keep-${run.slice(0, 8)}.myshopify.com`;
  const later = new Date(Date.now() + 86_400_000);
  const past = new Date(Date.now() - 1_000);
  t.after(async () => {
    await prisma.agentConnection.deleteMany({ where: { browserHash: run } });
    await prisma.agentAccessGrant.deleteMany({ where: { clientId: run } });
    await prisma.agentOAuthRequest.deleteMany({ where: { clientId: run } });
    await prisma.customerReturnSession.deleteMany({ where: { shop } });
    await prisma.returnDraft.deleteMany({ where: { shop } });
    await prisma.agentReturn.deleteMany({ where: { shop } });
    await prisma.emailSendWindow.deleteMany({ where: { key: { startsWith: run } } });
    await prisma.$disconnect();
  });
  async function connect(expiresAt = later) {
    const { id: connectionId } = await prisma.agentConnection.create({
      data: { clientId: run, scopes: ["returns:read"], browserHash: run, expiresAt: later },
    });
    const common = { connectionId, shop, csrfToken: "ci", expiresAt };
    await prisma.connectionEmail.create({
      data: { connectionId, sealedEmail: "sealed", emailHash: randomUUID(), source: "ONBOARDING" },
    });
    await prisma.agentStoreLink.create({ data: { connectionId, shop, customerSubjectHash: "ci" } });
    await prisma.agentStoreLinkRequest.create({ data: { id: randomUUID(), ...common } });
    await prisma.emailVerification.create({
      data: { id: randomUUID(), sealedEmail: "sealed", emailHash: "ci", matchNumber: 1, ...common },
    });
    await prisma.agentAccessGrant.create({
      data: {
        tokenHash: randomUUID(), publicId: randomUUID(), connectionId, clientId: run,
        resource: "ci", scopes: ["returns:read"], expiresAt,
      },
    });
    return connectionId;
  }
  const access = async (connectionId: string) => {
    const where = { connectionId };
    return {
      ended: Boolean((await prisma.agentConnection.findUniqueOrThrow({ where: { id: connectionId } })).revokedAt),
      grants: await prisma.agentAccessGrant.count({ where: { ...where, revokedAt: null } }),
      emails: await prisma.connectionEmail.count({ where }),
      links: await prisma.agentStoreLink.count({ where }),
      linkRequests: await prisma.agentStoreLinkRequest.count({ where }),
      checks: await prisma.emailVerification.count({ where }),
    };
  };
  const untouched = { ended: false, grants: 1, emails: 1, links: 1, linkRequests: 1, checks: 1 };

  await t.test("disconnecting one assistant ends only that connection", async () => {
    const [ended, kept] = [await connect(), await connect()];
    await prisma.$transaction((tx) => endConnection(tx, ended));
    assert.deepEqual(await access(ended), {
      ended: true, grants: 0, emails: 0, links: 0, linkRequests: 0, checks: 0,
    });
    assert.deepEqual(await access(kept), untouched);
  });

  await t.test("cleanup removes what expired and nothing that is still in use", async () => {
    const [current, expired] = [await connect(), await connect(past)];
    const record = (customerSubjectHash: string, status: string) =>
      prisma.agentReturn.create({
        data: {
          shop, customerSubjectHash, status, orderId: "gid://shopify/Order/1",
          idempotencyKey: randomUUID(), requestedLineItems: [],
        },
      });
    const settled = await record("still-a-customer", "RESOLVED");
    const owed = await record("redacted-owed", "AWAITING_ITEM");
    const erased = await record("redacted-settled", "RESOLVED");
    for (const [label, expiresAt] of [["current", later], ["expired", past]] as const) {
      await prisma.customerReturnSession.create({
        data: { id: `${run}-${label}`, shop, csrfToken: "ci", expiresAt },
      });
      await prisma.returnDraft.create({ data: { shop, orderName: label, expiresAt } });
      await prisma.emailSendWindow.create({ data: { key: `${run}-${label}`, sentAt: [], expiresAt } });
      await prisma.agentOAuthRequest.create({
        data: {
          id: `${run}-${label}`, clientId: run, resource: "ci", redirectUri: "ci", scopes: [],
          codeChallenge: "ci", browserHash: run, csrfToken: "ci", expiresAt,
        },
      });
    }
    // An hour-old access token whose refresh token still works is not finished.
    const refreshable = randomUUID();
    await prisma.agentAccessGrant.create({
      data: {
        tokenHash: refreshable, publicId: randomUUID(), clientId: run, resource: "ci", scopes: [],
        expiresAt: past, refreshTokenHash: randomUUID(), refreshExpiresAt: later,
      },
    });
    await pruneExpiredCustomerAccess();
    assert.ok(await prisma.agentAccessGrant.findUnique({ where: { tokenHash: refreshable } }));
    assert.deepEqual(await access(current), untouched);
    assert.deepEqual(await access(expired), {
      ended: false, grants: 0, emails: 1, links: 1, linkRequests: 0, checks: 0,
    });
    const only = [`${run}-current`];
    assert.deepEqual((await prisma.customerReturnSession.findMany({ where: { shop } })).map((row) => row.id), only);
    assert.deepEqual((await prisma.agentOAuthRequest.findMany({ where: { clientId: run } })).map((row) => row.id), only);
    assert.deepEqual((await prisma.emailSendWindow.findMany({ where: { key: { startsWith: run } } })).map((row) => row.key), only);
    assert.deepEqual((await prisma.returnDraft.findMany({ where: { shop } })).map((row) => row.orderName), ["current"]);
    assert.deepEqual(
      (await prisma.agentReturn.findMany({ where: { shop } })).map((row) => row.id).sort(),
      [settled.id, owed.id].sort(),
      `only ${erased.id}, erased and settled, is deleted`,
    );
  });
});
