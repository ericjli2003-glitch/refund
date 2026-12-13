# Shopify storefront release and reviewer checks

This source change does not publish a theme or submit an app version for review.
Shopify's [network-access announcement](https://shopify.dev/changelog/posts/network-access-declarations-are-now-required-for-apps-that-run-on-the-online-store)
says missing declarations block public app deployments and submissions starting
December 8, 2026, and delist/block new installs on January 1, 2027. Follow
[Shopify's storefront test procedure](https://shopify.dev/docs/apps/build/security/storefront/declare-network-access).

| Surface | What the online store uses | Declaration |
| --- | --- | --- |
| AI return assistance app embed | The store's site tools fetch only its own Shopify app proxy: `/apps/refund/readiness.json` and `/apps/refund/start-return` by default. The optional intake MCP endpoint advertised by the embed uses the same Shopify proxy. No app code on the storefront calls an external origin. | `allowed_sources = []` |
| **Start a return**, **Continue to my return**, and **Ask the store directly instead of using automated review** | Links use Gooper's `/start-return` and `/manual-return/<shop>`. The app proxy handoff and optional Gooper paragraph in the store's refund policy also link to Gooper. | `allowed_navigation_hosts = ["gooper.io"]` |
| Shopify-served assets and app proxy | The theme extension JS/CSS are packaged assets served by Shopify. `/apps/refund` and its guide and manifest are on the merchant's storefront; a merchant can rename the proxy path. | No separate entry for Shopify's CDN, app proxy URL, or the merchant's own domain. |
| Native account sign-in and embedded admin | The customer reaches Gooper first. Shopify login navigates from that top-level Gooper page, not from a storefront link. Shopify Admin calls, Partner API, email, and server hosting are not storefront fetches. | No Shopify account, Admin, Render, email service, wildcard, or other agent domains are needed here. |

`npm run storefront:check` verifies that the deployed Liquid snippet's origin
matches the selected app configuration. **The storefront declaration is not
the Admin API IP allowlist.** An owner must separately verify the IP allowlist
in Shopify Dev Dashboard against the hosting provider's actual fixed outbound
addresses for every process calling Shopify Admin. Do not guess addresses or
add a broad fallback range.

## Review a fresh dev installation

1. Use a dedicated development store with the **Network access testing**
   feature preview enabled and no other apps. Shopify combines all apps'
   declarations, so other apps can hide a missing host. Use a separate local
   QA config for the actual dev origin and its exact navigation host if it uses a tunnel.
   Regenerate the Liquid origin from that same config. Don't put a dev tunnel
   in the tracked production declaration.
2. Keep `shopify app dev` running for this dev store while testing. Turn on
   **App embeds → AI return assistance** and **Show the return button**. For
   the network test use the store's actual `*.myshopify.com` storefront URL,
   not the theme editor, theme preview, or localhost. In the browser Network
   panel confirm the storefront **document response** has a
   `Content-Security-Policy-Report-Only` header. Use a dev-only storefront;
   don't publish or alter a merchant's live theme to test.
3. Open and close **Start a return**, choose **Continue to my return**, and
   try the human-review instructions. Also visit the proxy's storefront
   handoff and guide. If browser-native Site Tools are available, exercise
   both tools with synthetic data. Browser Network should show only
   same-origin JSON requests for readiness and draft creation. The draft
   yields a Gooper link to continue separately; nothing is submitted. The
   console should report no Gooper-origin fetch violations. No navigation
   interstitial is useful UX evidence, not proof that Shopify read the
   navigation declaration. Network access testing reports, not blocks; save
   the exact configuration, header and console evidence. Repeat against the
   current candidate after a storefront/config change and before resubmission.
4. Separately do the shopper flow on the unpublished draft theme in clean
   Chrome and Safari private sessions. Select current Shopify Customer Accounts,
   place and fulfill a test-gateway order using the reviewer's own inbox, open
   the preview outside the editor, and use Shopify-hosted one-time-code
   sign-in. Check the first callback returns to Gooper without reopening the
   portal. Reach the correct order, item, amount, currency and payment method;
   select **Get refund quote** and stop when the quote appears. Do not submit a return or refund. The draft
   preview verifies the journey, **not** the storefront network declaration.
   Don't represent this login method as approved by App Review until Shopify
   confirms it.

## Access and compatibility

- **Release order:** Publish the backend proxy handler first, then release the
  matching Shopify theme extension and network declaration together after QA.
  The legacy public intake/readiness APIs remain available for older embeds and
  independent clients; this patch does not change those APIs.
- **Custom app-proxy path:** Keep the app embed's **Gooper app proxy path** at
  `/apps/refund` unless the merchant changed the Gooper **App proxy URL** in
  Shopify Admin. If customized, use the same relative path in the embed,
  such as `/tools/returns`. Allowed Shopify prefixes are `/a/`, `/apps/`,
  `/community/`, and `/tools/`. A full URL does not work. App installation
  and theme settings are separate, so changing the Admin value does not
  automatically update the embed. Existing default embeds need no change. A
  missing, invalid, or mismatched proxy does not affect the normal return
  button or the receipt-based manual review. Site Tools do not send order
  hints until the proxy identifies the current store and prefix.
- Gooper does not request or use permission to write Shopify theme files.
  The supported app embed and app-proxy guide replace direct theme publishing.
  The optional, merchant-initiated refund-policy update is a separate Shopify
  scope; it does not edit a theme. Stores that previously used direct
  publishing might still have a section in their theme. Do not delete or
  rewrite it automatically; the merchant can remove it in Shopify if needed.
- The Customer Account flow retains `customer_read_customers` (verify the
  signed-in customer ID), `customer_read_orders` (eligible purchases and quote)
  and `customer_write_customers` (customer-authorized
  [`orderRequestReturn`](https://shopify.dev/docs/api/customer/2026-07/mutations/orderRequestReturn)).
  Shopify's [self-serve returns guide](https://shopify.dev/docs/apps/build/orders-fulfillment/returns-apps/build-self-serve-returns)
  confirms the latter two. The extra Customer Account order-write scope is
  not used by Gooper. This does not remove the separate Admin order-write
  scope used by the merchant's refund workflow. Verify the revised grants after
  reinstall on the clean dev store and rehearse the quote with the reduced
  scopes. Protected customer data approval is configured separately; do not
  infer it from a working dev-store test.
