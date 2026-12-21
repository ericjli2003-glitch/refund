import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { eraseShop, matchesShop } from "../services/shopify-erasure.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload, triggeredAt } = await authenticate.webhook(request);
  if (topic !== "APP_UNINSTALLED" || !matchesShop(shop, payload?.myshopify_domain))
    return new Response(null, { status: 400 });
  return eraseShop(shop, triggeredAt);
};
