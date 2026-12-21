import assert from "node:assert/strict";
import test from "node:test";
import {
  ApiVersion,
  AppDistribution,
  Session,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import {
  abstractFetch,
  setAbstractFetchFunc,
} from "@shopify/shopify-api/runtime";
import {
  diagnoseOfflineAdmin,
  observeOfflineLoad,
  observeOfflineStore,
} from "./offline-token.server";

const shop = "fixture.myshopify.com";

test("offline Admin uses SDK rotation and exposes only safe outcomes", async (t) => {
  const original = abstractFetch;
  t.after(() => setAbstractFetchFunc(original));
  let requests = 0;
  let rejected = false;
  setAbstractFetchFunc(async (_url, options) => {
    requests++;
    const body = JSON.parse(String(options?.body));
    assert.equal(body.grant_type, "refresh_token");
    assert.equal(body.refresh_token, "fixture-refresh");
    return rejected
      ? Response.json({ error: "fixture-sensitive-body" }, { status: 500 })
      : Response.json({
          access_token: "fixture-rotated",
          refresh_token: "fixture-new-refresh",
          expires_in: 3600,
          refresh_token_expires_in: 86400,
          scope: "",
        });
  });
  let session: Session | undefined = new Session({
    id: "offline_" + shop,
    shop,
    state: "",
    isOnline: false,
    expires: new Date(Date.now() + 60_000),
    accessToken: "fixture-old",
    refreshToken: "fixture-refresh",
  });
  const storageError = new Error("fixture-sensitive-storage");
  let failSave = false;
  const sdk = shopifyApp({
    apiKey: "fixture-key",
    apiSecretKey: "fixture-secret",
    apiVersion: ApiVersion.July26,
    appUrl: "https://example.invalid",
    distribution: AppDistribution.AppStore,
    future: { expiringOfflineAccessTokens: true },
    logger: { log: () => {} },
    sessionStorage: {
      async loadSession() {
        observeOfflineLoad(session);
        return session;
      },
      storeSession(next: Session) {
        return observeOfflineStore(async () => {
          if (failSave) throw storageError;
          session = next;
          return true;
        });
      },
      deleteSession: async () => false,
      deleteSessions: async () => false,
      findSessionsByShop: async () => [],
    },
  });
  const admin = diagnoseOfflineAdmin(sdk.unauthenticated.admin);
  const events: unknown[][] = [];
  const capture = (...args: unknown[]) => {
    events.push(args);
  };
  t.mock.method(console, "info", capture);
  t.mock.method(console, "warn", capture);
  const initial = session;
  const rotated = await admin(shop);
  assert.equal(rotated.session.accessToken, "fixture-rotated");
  assert.equal(session.refreshToken, "fixture-new-refresh");
  await admin(shop);
  assert.equal(requests, 1);
  assert.deepEqual(events, [
    ["Shopify offline token", { outcome: "refreshed" }],
  ]);

  session = initial;
  failSave = true;
  await assert.rejects(admin(shop), (error) => error === storageError);
  rejected = true;
  session.refreshTokenExpires = new Date(0);
  await assert.rejects(
    admin(shop),
    (error) => error instanceof Response && error.status === 500,
  );
  assert.equal(requests, 3);
  session.refreshToken = undefined;
  assert.equal((await admin(shop)).session, initial);
  session = undefined;
  await assert.rejects(admin(shop));
  assert.equal(requests, 3);
  assert.deepEqual(events.slice(1), [
    [
      "Shopify offline token",
      { outcome: "store_failed", refreshExpired: undefined },
    ],
    [
      "Shopify offline token",
      { outcome: "refresh_failed", refreshExpired: true },
    ],
    ["Shopify offline token", { outcome: "missing_refresh_token" }],
    [
      "Shopify offline token",
      { outcome: "missing_session", refreshExpired: undefined },
    ],
  ]);
});
