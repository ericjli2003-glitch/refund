import "@shopify/shopify-app-react-router/adapters/node";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  ApiVersion,
  AppDistribution,
  shopifyApp,
  type Session,
} from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";
import { POLARIS_URL } from "./polaris";
import { provisionMerchant } from "./services/merchant-directory.server";
import { lockShopLifecycle } from "./services/shopify-erasure.server";
import {
  diagnoseOfflineAdmin,
  observeOfflineLoad,
  observeOfflineStore,
} from "./services/offline-token.server";

// The SDK uses storeSession for both interactive exchange and refresh.
// Only interactive exchange may establish a new installation. Bind a refresh
// to the credentials it actually loaded, including proxy calls.
const refresh = new AsyncLocalStorage<{ previous?: Session; loadedAt?: number }>();
function withRefreshGuard<A extends unknown[], R>(run: (...args: A) => R) {
  return (...args: A) => refresh.run({}, () => run(...args));
}

// No webhook here needs the store's session, and the SDK renews an old token
// whenever it loads one. A refused renewal fails the delivery with a 500, so an
// uninstalled store would never be erased. The signature is checked first.
const inWebhook = new AsyncLocalStorage<true>();

class SessionStorage extends PrismaSessionStorage<typeof prisma> {
  private originalTokens = new WeakMap<Session, string>();

  override async loadSession(id: string) {
    if (inWebhook.getStore()) return undefined;
    const loadedAt = Date.now();
    const session = await super.loadSession(id);
    if (session?.accessToken) this.originalTokens.set(session, session.accessToken);
    const attempt = refresh.getStore();
    if (attempt) Object.assign(attempt, { previous: session, loadedAt });
    observeOfflineLoad(session);
    return session;
  }

  override storeSession(session: Session) {
    if (session.isOnline) return super.storeSession(session);
    return observeOfflineStore(async () => {
      const { id, shop, accessToken } = session;
      if (!accessToken) {
        // A late 401 must invalidate only the token that received it.
        const original = this.originalTokens.get(session);
        if (!original) return false;
        await prisma.session.updateMany({
          where: { id, shop, accessToken: original },
          data: { accessToken: "" },
        });
        return true;
      }
      const credentials = {
        accessToken,
        scope: session.scope ?? null,
        expires: session.expires ?? null,
        refreshToken: session.refreshToken ?? null,
        refreshTokenExpires: session.refreshTokenExpires ?? null,
      };
      const attempt = refresh.getStore();
      if (attempt) {
        const previous = attempt.previous;
        if (previous?.id !== id || !previous.refreshToken || !attempt.loadedAt)
          throw new Error("Offline session missing during refresh.");
        const result = await prisma.session.updateMany({
          where: {
            id, shop, refreshToken: previous.refreshToken,
            OR: [
              { lastAuthenticatedAt: null },
              { lastAuthenticatedAt: { lt: new Date(attempt.loadedAt) } },
            ],
          },
          data: credentials,
        });
        if (!result.count) {
          // Another request renewed this store first. Use the pair it saved and
          // drop ours, so no unsaved token is ever used. A store uninstalled or
          // signed in again since the load must not continue on this refresh.
          const saved = await prisma.session.findFirst({ where: { id, shop } });
          if (
            !saved?.accessToken ||
            !saved.refreshToken ||
            !saved.expires ||
            saved.refreshToken === previous.refreshToken ||
            saved.expires.getTime() <= Date.now() + 5 * 60_000 ||
            (saved.lastAuthenticatedAt?.getTime() ?? 0) >= attempt.loadedAt
          )
            throw new Error("Offline session changed during refresh.");
          session.accessToken = saved.accessToken;
          session.scope = saved.scope ?? undefined;
          session.expires = saved.expires;
          session.refreshToken = saved.refreshToken ?? undefined;
          session.refreshTokenExpires = saved.refreshTokenExpires ?? undefined;
        }
      } else {
        await prisma.$transaction(async (db) => {
          await lockShopLifecycle(db, shop);
          const data = { ...credentials, state: session.state, lastAuthenticatedAt: new Date() };
          await db.session.upsert({
            where: { id },
            create: { id, shop, isOnline: false, ...data },
            update: data,
          });
        });
      }
      this.originalTokens.set(session, session.accessToken ?? accessToken);
      return true;
    });
  }
}

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.July26,
  polarisUrl: POLARIS_URL,
  scopes: process.env.SCOPES?.split(","),
  appUrl: process.env.SHOPIFY_APP_URL || "",
  authPathPrefix: "/auth",
  sessionStorage: new SessionStorage(prisma),
  distribution: AppDistribution.AppStore,
  hooks: {
    afterAuth: async ({ session, admin }) => {
      await provisionMerchant(session.shop, admin);
    },
  },
  future: {
    expiringOfflineAccessTokens: true,
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
});

export default shopify;
export const apiVersion = ApiVersion.July26;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const authenticate = {
  ...shopify.authenticate,
  webhook: ((request: Request) =>
    inWebhook.run(true, () =>
      shopify.authenticate.webhook(request),
    )) as typeof shopify.authenticate.webhook,
  public: {
    ...shopify.authenticate.public,
    appProxy: withRefreshGuard(shopify.authenticate.public.appProxy),
  },
};
export const unauthenticated = {
  ...shopify.unauthenticated,
  admin: diagnoseOfflineAdmin(withRefreshGuard(shopify.unauthenticated.admin)),
  storefront: withRefreshGuard(shopify.unauthenticated.storefront),
};
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;
