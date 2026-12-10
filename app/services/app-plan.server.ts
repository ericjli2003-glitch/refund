import { z } from "zod";
import { adminData, type AdminGraphql } from "./shopify-admin.server";

// Shopify App Pricing uses the Partner API as the source of truth. The
// Admin subscription projection can reflect a scheduled change too early.
const ID = (kind: "App" | "Shop") =>
  new RegExp("^gid://shopify/" + kind + "/[1-9][0-9]*$");

const partnerResult = z.object({
  errors: z.array(z.unknown()).max(0).optional(),
  data: z.object({
    activeSubscription: z.object({
      app: z.object({ id: z.string() }),
      shop: z.object({ id: z.string() }),
      cancelAtEndOfCycle: z.boolean(),
      currentBillingCycle: z.object({ endTime: z.string() }).nullable(),
      trialEndsAt: z.string().nullable(),
      items: z.array(z.object({ handle: z.string().nullable() })),
    }).nullable(),
  }),
});

type Subscription = z.infer<typeof partnerResult>["data"]["activeSubscription"];
type AppPlan = {
  name: "Starter" | "Growth" | null;
  cancelAtEndOfCycle: boolean;
  currentPeriodEnd: string | null;
};
type AdminInfo = {
  shop: { id: string };
  currentAppInstallation: { app: { handle: string | null } };
};

const ADMIN_INFO = `#graphql
  query AppPlanShop {
    shop { id }
    currentAppInstallation { app { handle } }
  }`;

const PARTNER_QUERY = `#graphql
  query GooperActiveSubscription($appId: ID!, $shopId: ID!) {
    activeSubscription(appId: $appId, shopId: $shopId) {
      app { id }
      shop { id }
      cancelAtEndOfCycle
      currentBillingCycle { endTime }
      trialEndsAt
      items { handle }
    }
  }`;

function unavailable() {
  return new Response("Shopify billing is temporarily unavailable. Reload to try again.", {
    status: 503,
    headers: { "Retry-After": "10", "Cache-Control": "no-store" },
  });
}

export async function fetchPartnerSubscription(
  shopId: string,
  environment = process.env,
  request = fetch,
): Promise<Subscription> {
  const organization = environment.SHOPIFY_PARTNER_ORG_ID;
  const appId = environment.SHOPIFY_APP_GID;
  const token = environment.SHOPIFY_PARTNER_API_ACCESS_TOKEN;
  if (!organization || !/^[1-9][0-9]*$/.test(organization) ||
      !appId || !ID("App").test(appId) || !ID("Shop").test(shopId) || !token) {
    throw unavailable();
  }
  try {
    const response = await request(
      `https://partners.shopify.com/${organization}/api/2026-10/graphql.json`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
        body: JSON.stringify({ query: PARTNER_QUERY, variables: { appId, shopId } }),
        signal: AbortSignal.timeout(5000),
        redirect: "error",
      },
    );
    if (!response.ok) throw unavailable();
    const { data } = partnerResult.parse(await response.json());
    const result = data.activeSubscription;
    if (result && (result.app.id !== appId || result.shop.id !== shopId)) {
      throw unavailable();
    }
    return result;
  } catch {
    // Never turn failed checks into a subscription upsell or expose credentials.
    throw unavailable();
  }
}

export function displayAppPlan(subscription: Subscription): AppPlan | null {
  if (!subscription) return null;
  const handles = new Set(subscription.items.map(({ handle }) => handle));
  const starter = handles.has("starter");
  const growth = handles.has("growth");
  return {
    name: starter === growth ? null : starter ? "Starter" : "Growth",
    cancelAtEndOfCycle: subscription.cancelAtEndOfCycle,
    currentPeriodEnd: subscription.currentBillingCycle?.endTime ?? subscription.trialEndsAt,
  };
}

// Share concurrent revalidations without retaining possibly stale entitlements
// or caching an unsubscribed response across Shopify's plan approval redirect.
const inFlight = new Map<string, Promise<Subscription>>();
function activeSubscription(shopId: string) {
  const pending = inFlight.get(shopId);
  if (pending) return pending;
  const request = fetchPartnerSubscription(shopId).finally(() => inFlight.delete(shopId));
  inFlight.set(shopId, request);
  return request;
}

export async function planStatus(admin: AdminGraphql) {
  const { shop, currentAppInstallation } = await adminData<AdminInfo>(
    admin, ADMIN_INFO, {}, "Shopify did not return the store and app information.",
  );
  const appHandle = currentAppInstallation.app.handle;
  if (!appHandle || !shop?.id) throw unavailable();
  return { appHandle, plan: displayAppPlan(await activeSubscription(shop.id)) };
}

// Shopify's hosted plan selection page, for the `redirect` helper from
// `authenticate.admin`, which expands `shopify://admin` to this store's admin.
export const planSelectionPath = (appHandle: string) =>
  `shopify://admin/charges/${encodeURIComponent(appHandle)}/pricing_plans`;

// The same page as a plain URL, for a link the merchant clicks.
export const planSelectionUrl = (shop: string, appHandle: string) =>
  `https://admin.shopify.com/store/${encodeURIComponent(
    shop.replace(/\.myshopify\.com$/, ""),
  )}/charges/${encodeURIComponent(appHandle)}/pricing_plans`;
