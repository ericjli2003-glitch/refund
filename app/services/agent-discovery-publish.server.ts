import { appOrigin } from "./customer-security.server";
import { adminData, type AdminGraphql } from "./shopify-admin.server";

// Optional, merchant-approved updates to Shopify Settings > Policies.
// Storefront discovery is served by the app proxy and supported app embed.
export const REFUND_POLICY_SCOPE = "write_legal_policies";

export class DiscoveryPermissionError extends Error {
  constructor(public scope: string, message: string) {
    super(message);
  }
}

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        character
      ]!,
  );

// The refund policy paragraph, found again by its opening words. Shopify's
// policy editor keeps paragraphs and links but may drop attributes, so the
// text itself is the marker.
const POLICY_LEAD = "Returns through Gooper.io:";
const POLICY_START = /(?:<strong>)?Returns through Gooper\.io:(?:<\/strong>)?/i;
const POLICY_END =
  "Refunds go to the original payment method, after the customer confirms the exact items and amount.";

function policySentences(origin: string, shop: string) {
  const portal = escapeHtml(origin + "/returns/" + shop);
  return [
    "This store handles returns and refunds through Gooper.io.",
    'Start a return at <a href="' + portal + '">' + portal + "</a>.",
    "ChatGPT can provide a refund quote or check return status, but cannot submit a return or issue a refund.",
    "Use the storefront return link above to finish.",
    "Where supported, Claude can submit an eligible return after you confirm it.",
    "The Gooper.io connector is at " +
      escapeHtml(origin) +
      "/mcp for the store " +
      escapeHtml(shop) +
      ".",
    POLICY_END,
  ];
}

export function refundPolicyParagraph(shop: string) {
  return (
    "<p><strong>" +
    POLICY_LEAD +
    "</strong> " +
    policySentences(appOrigin(), shop).join(" ") +
    "</p>"
  );
}

export function policyWithGooperParagraph(body: string, paragraph: string) {
  return paragraph + "\n" + policyWithoutGooperParagraph(body);
}

// Match the known generated sentences independently. Text or markup between
// sentences belongs to the merchant, even inside the generated paragraph.
export function policyWithoutGooperParagraph(body: string) {
  const start = POLICY_START.exec(body);
  if (!start) return body;
  const end = body.indexOf(POLICY_END, start.index);
  if (end === -1) return body;
  const block = body.slice(start.index + start[0].length, end + POLICY_END.length);
  if (/<\/?p\b/i.test(block)) return body;
  const link =
    /Start a return at <a\b(?=[^>]*>[^<]*<\/a>\.)[^<]*?(https?:\/\/[a-z0-9.:-]+)\/returns\/([a-z0-9-]+\.myshopify\.com)[^<]*<\/a>\./i.exec(
      block,
    );
  if (!link) return body;
  const sentences = policySentences(link[1], link[2]);
  sentences[1] = link[0];
  let cursor = 0;
  let retained = "";
  for (const sentence of sentences) {
    const next = block.indexOf(sentence, cursor);
    // A sentence the merchant deleted or reworded is no longer Gooper.io's to remove.
    if (next === -1) continue;
    retained += block.slice(cursor, next).replace(/^ /, "");
    cursor = next + sentence.length;
  }
  const before = body.slice(0, start.index);
  const after = body.slice(end + POLICY_END.length);
  const open = /<p\b[^>]*>$/i.exec(before);
  if (open && /^<\/p>/i.test(after)) {
    if (!retained.trim()) return before.slice(0, open.index) + after.replace(/^<\/p>\r?\n?/i, "");
    return before + retained.trim() + after;
  }
  return before + retained + after;
}

export const hasGooperParagraph = (body: string | null | undefined) =>
  Boolean(body && policyWithoutGooperParagraph(body) !== body);

// Shopify reports a missing scope or exemption as a top-level ACCESS_DENIED
// error, which adminData would otherwise turn into a generic failure.
async function adminRequest<T>(
  admin: AdminGraphql,
  query: string,
  variables: Record<string, unknown>,
  failure: string,
  scope: string,
) {
  try {
    return await adminData<T>(admin, query, variables, failure);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (/access denied|access_denied|write_legal_policies/i.test(message))
      throw new DiscoveryPermissionError(
        scope,
        "Gooper.io needs your permission to edit store policies.",
      );
    throw error;
  }
}

export async function grantedScopes(admin: AdminGraphql) {
  const data = await adminData<{
    currentAppInstallation: { accessScopes: Array<{ handle: string }> };
  }>(
    admin,
    `#graphql
      query GooperGrantedScopes {
        currentAppInstallation { accessScopes { handle } }
      }`,
    {},
    "Shopify could not read Gooper.io's permissions.",
  );
  return new Set(data.currentAppInstallation.accessScopes.map((scope) => scope.handle));
}

async function refundPolicyBody(admin: AdminGraphql) {
  const data = await adminRequest<{
    shop: { shopPolicies: Array<{ type: string; body: string; url: string }> };
  }>(
    admin,
    `#graphql
      query GooperRefundPolicy {
        shop { shopPolicies { type body url } }
      }`,
    {},
    "Shopify could not read your refund policy.",
    REFUND_POLICY_SCOPE,
  );
  return data.shop.shopPolicies.find((policy) => policy.type === "REFUND_POLICY") ?? null;
}

export async function refundPolicyStatus(admin: AdminGraphql) {
  const policy = await refundPolicyBody(admin);
  return {
    exists: Boolean(policy?.body.trim()),
    published: hasGooperParagraph(policy?.body),
    url: policy?.url ?? null,
  };
}

async function writeRefundPolicy(admin: AdminGraphql, body: string) {
  const data = await adminRequest<{
    shopPolicyUpdate: { userErrors: Array<{ message: string }> };
  }>(
    admin,
    `#graphql
      mutation GooperRefundPolicyWrite($shopPolicy: ShopPolicyInput!) {
        shopPolicyUpdate(shopPolicy: $shopPolicy) {
          shopPolicy { id }
          userErrors { field message }
        }
      }`,
    { shopPolicy: { type: "REFUND_POLICY", body } },
    "Shopify did not save your refund policy.",
    REFUND_POLICY_SCOPE,
  );
  const errors = data.shopPolicyUpdate.userErrors;
  if (errors.length) throw new Error(errors.map((error) => error.message).join("; "));
}

// Adds Gooper.io's paragraph to the top of the store's own refund policy.
// A store without a refund policy is asked to write one first: Gooper.io
// doesn't create legal text on the merchant's behalf.
export async function publishRefundPolicyParagraph(admin: AdminGraphql, shop: string) {
  const policy = await refundPolicyBody(admin);
  if (!policy?.body.trim())
    throw new Error(
      "Your store has no refund policy yet. Add one in Shopify under Settings > Policies, then try again.",
    );
  const next = policyWithGooperParagraph(policy.body, refundPolicyParagraph(shop));
  if (next !== policy.body) await writeRefundPolicy(admin, next);
}

export async function removeRefundPolicyParagraph(admin: AdminGraphql) {
  const policy = await refundPolicyBody(admin);
  if (!policy || !hasGooperParagraph(policy.body)) return;
  await writeRefundPolicy(admin, policyWithoutGooperParagraph(policy.body));
}

export type DiscoveryStatus = {
  policy: { permission: boolean; published: boolean; exists: boolean; error: string | null };
};

const statusError = (error: unknown) =>
  error instanceof Error ? error.message : "Shopify didn't answer.";

// What the dashboard shows for each button. A read that fails is shown as a
// message rather than failing the whole dashboard.
export async function discoveryStatus(admin: AdminGraphql): Promise<DiscoveryStatus> {
  let scopes = new Set<string>();
  try {
    scopes = await grantedScopes(admin);
  } catch {
    /* Treated as not yet granted; the button asks again. */
  }
  const policy: DiscoveryStatus["policy"] = {
    permission: scopes.has(REFUND_POLICY_SCOPE),
    published: false,
    exists: false,
    error: null,
  };
  if (policy.permission) {
    try {
      const status = await refundPolicyStatus(admin);
      policy.published = status.published;
      policy.exists = status.exists;
    } catch (error) {
      policy.error = statusError(error);
    }
  }
  return { policy };
}
