# Automatic return postage

A merchant authorizes shipping once. Gooper checks the authorization and buys postage for qualifying shopper-confirmed MCP returns. There is no merchant approval screen for an individual shipment. The merchant's EasyPost account pays for the label, and the shopper's existing refund quote stays unchanged.

## Setup

1. Configure a Shopify App Pricing plan for automatic labels. Put its exact active subscription name in the comma-separated `GOOPER_POSTAGE_PLANS` allowlist. Leave the list empty to deny all plans. Test subscriptions and free development plans are excluded. This code does not publish plans or create Shopify charges.
2. In **Automatic labels**, save the store's EasyPost API key, warehouse, origin countries, approved carrier and service pairs, currency, maximum quoted rate per label, box dimensions, empty packaging weight, maximum packed weight and unit limit. Include only unrestricted goods and routes the account supports. A standard prepaid label can cost money even if unused. Carrier fees, adjustments and duties can apply separately.
3. Authorize automatic purchases. For international shipments, authorize only paperless routes with accurate catalog details and an authorized customs signer. The app requires a phone, USD line values, HS codes, country of origin and weight for these returns. Exclude routes that require special filings, tax IDs, physical paperwork or restricted goods handling.
4. Confirm that ordinary shipping instructions work for unsupported parcels. Choose the existing refund timing separately. Refunds on receipt still require a receipt event.

The connection and rules are encrypted and bound to the store. Disconnecting invalidates the prior authorization. Finish any active shipments before rotating credentials. Only the backend can reach the postage provider. The assistant never receives the account key or editable shipping parameters.

## Shopper flow

The quote describes address use and the potential label. Only after confirmation does the app save a job with the return. The job is bound to the approved rules revision. A return still awaiting approval cannot buy postage. When the return qualifies, Gooper uses the order address, confirmed line quantities and Shopify inventory weights to prepare one parcel. It chooses the least expensive permitted rate in the exact approved currency. The original checkout address is the only supported origin.

On success Shopify receives the label and tracking and is asked to notify the shopper. The MCP confirmation can return a print link immediately. When a provider takes longer, the background worker continues independently. The shopper can check status in chat or the portal. The shopper prints the label, covers old labels, attaches it to the box and keeps the drop-off receipt.

A blocked route, over-budget rate or incomplete data falls back to the store's instructions. After a purchase reservation Gooper can retrieve that shipment but never retries the purchase. An uncertain Shopify notification is reconciled from the reverse delivery. An unresolved transaction requires investigation instead of another purchase. There is no automatic refund or void of a carrier charge.

## Release checks

- Leave `GOOPER_LIVE_POSTAGE=false` until release authorization. The worker and quote enrollment are disabled by default. Apply both additive Prisma migrations.
- Verify Shopify protected customer data access, inventory and order fields, plan matching, carrier credentials, rates, sample PDFs and customs behavior on representative domestic and international lanes. Check the original address and one-box assumption. Review provider and privacy requirements before enabling live purchases.
- Exercise the provider and Shopify integrations separately with synthetic data. The automated suite simulates external APIs and concurrent submissions. Test-mode carrier responses cannot purchase or attach labels in this service. A real end-to-end purchase requires separate explicit authorization.
- Use the production HTTP entrypoint for the automatic recovery loop. Customer redaction deletes job and shipment references. Store removal cascades to account credentials. EasyPost and carrier records follow their own retention policies.

## Guided setup

**Return automation → Set up with Claude or ChatGPT** provides a store-specific interview. Paste the proposed JSON into Gooper to compare and fill return policy settings. The merchant still controls saving, billing, directory visibility, shipment rules and spending authorization.

## References

- [EasyPost shipments](https://docs.easypost.com/docs/shipments) and [return direction](https://docs.easypost.com/docs/shipments/returns)
- [Customs declarations](https://docs.easypost.com/docs/customs-infos) and [customs items](https://docs.easypost.com/docs/customs-items)
- [Shopify reverse deliveries](https://shopify.dev/docs/api/admin-graphql/2026-07/mutations/reverseDeliveryCreateWithShipping)
