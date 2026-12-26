import { refundsEnabled } from "./refund-controls.server";
import { adminData, type AdminGraphql } from "./shopify-admin.server";

// Gooper.io charges through Shopify App Pricing (App Store requirement 1.2.1).
// The plans live in the Partner Dashboard and Shopify hosts the page where a
// merchant picks, upgrades or downgrades one, so Gooper.io never creates a
// charge itself: it only reads the store's subscription and sends merchants
// without one to that page.

export type AppPlan = {
  name: string;
  test: boolean;
  freeDevelopmentTest: boolean;
  trialDays: number;
  currentPeriodEnd: string | null;
};

export type PlanStatus = {
  appHandle: string;
  plan: AppPlan | null;
};

type AppPlanData = {
  shop: { plan: { partnerDevelopment: boolean } };
  currentAppInstallation: {
    app: { handle: string | null };
    activeSubscriptions: Array<{
      name: string;
      status: string;
      test: boolean;
      trialDays: number;
      currentPeriodEnd: string | null;
      lineItems: Array<{
        plan: {
          pricingDetails: {
            __typename: string;
            price?: { amount: string };
          };
        };
      }>;
    }>;
  };
};

const APP_PLAN_QUERY = `#graphql
  query AppPlan {
    shop { plan { partnerDevelopment } }
    currentAppInstallation {
      app { handle }
      activeSubscriptions {
        name
        status
        test
        trialDays
        currentPeriodEnd
        lineItems {
          plan {
            pricingDetails {
              __typename
              ... on AppRecurringPricing { price { amount } }
            }
          }
        }
      }
    }
  }`;

export function planStatusFrom(data: AppPlanData): PlanStatus {
  const appHandle = data.currentAppInstallation.app.handle;
  if (!appHandle)
    throw new Error("Shopify did not return Gooper.io's app handle.");
  const active = data.currentAppInstallation.activeSubscriptions.find(
    (subscription) => subscription.status === "ACTIVE",
  );
  return {
    appHandle,
    plan: active
      ? {
          name: active.name,
          test: active.test,
          // Current Shopify App Pricing dev-store subscriptions use $0 prices
          // instead of the legacy Billing API test flag. Do not infer free
          // billing from dev-store status or a trial alone.
          freeDevelopmentTest:
            data.shop.plan.partnerDevelopment &&
            active.lineItems.length > 0 &&
            active.lineItems.every(({ plan }) => {
              const pricing = plan.pricingDetails;
              return (
                pricing.__typename === "AppRecurringPricing" &&
                pricing.price?.amount != null &&
                /^0+(?:\.0+)?$/.test(pricing.price.amount)
              );
            }),
          trialDays: active.trialDays,
          currentPeriodEnd: active.currentPeriodEnd,
        }
      : null,
  };
}

export async function planStatus(admin: AdminGraphql) {
  return planStatusFrom(
    await adminData<AppPlanData>(
      admin,
      APP_PLAN_QUERY,
      {},
      "Shopify did not return Gooper.io's plan.",
    ),
  );
}

// Shopify's hosted plan selection page, for the `redirect` helper from
// `authenticate.admin`, which expands `shopify://admin` to this store's admin.
export const planSelectionPath = (appHandle: string) =>
  `shopify://admin/charges/${encodeURIComponent(appHandle)}/pricing_plans`;

const requestPlans = new WeakMap<Request, Promise<PlanStatus>>();

// Never grant paid dashboard access when billing fails. Only authenticated
// loaders may offer the off-only page instead of the normal plan redirect.
export async function authenticateDashboardAdmin(request: Request) {
  const { authenticate } = await import("../shopify.server");
  const context = await authenticate.admin(request);
  try {
    return await requireAppPlan(context, request);
  } catch (error) {
    if (
      !new URL(request.url).searchParams.has("continueToPlan") &&
      (await refundsEnabled(context.session.shop))
    )
      throw context.redirect("/app/refunds-off");
    throw error;
  }
}

// Child loaders can run independently and actions run before revalidation.
// Check the current installation before reading merchant data or making changes.
export async function requireAppPlan<
  T extends {
    admin: AdminGraphql;
    redirect: (url: string, options: { target: "_top" }) => Response;
  },
>(context: T, request: Request) {
  let pending = requestPlans.get(request);
  if (!pending) {
    pending = planStatus(context.admin);
    requestPlans.set(request, pending);
  }
  const { appHandle, plan } = await pending;
  if (!plan)
    throw context.redirect(planSelectionPath(appHandle), { target: "_top" });
  return { ...context, appHandle, plan };
}

export async function authenticatePlanAdmin(request: Request) {
  const { authenticate } = await import("../shopify.server");
  return requireAppPlan(await authenticate.admin(request), request);
}

// The same page as a plain URL, for a link the merchant clicks.
export const planSelectionUrl = (shop: string, appHandle: string) =>
  `https://admin.shopify.com/store/${encodeURIComponent(
    shop.replace(/\.myshopify\.com$/, ""),
  )}/charges/${encodeURIComponent(appHandle)}/pricing_plans`;
