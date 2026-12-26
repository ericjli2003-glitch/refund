import { hasScope } from "./shopify-admin.server";
import { isWixStore, storeInstallation } from "./store-platform.server";

export const orderWindowLimit = (scope?: string | null) =>
  hasScope(scope, "read_all_orders") ? 365 : 59;

export async function effectivePolicy<
  T extends { returnWindowDays: number } | null,
>(shop: string, policy: T): Promise<T> {
  if (!policy || policy.returnWindowDays <= 59 || isWixStore(shop))
    return policy;
  const limit = orderWindowLimit((await storeInstallation(shop))?.scope);
  return {
    ...policy,
    returnWindowDays: Math.min(limit, policy.returnWindowDays),
  };
}
