# Merchant-paid return postage

Open **Return labels** in Gooper's authenticated Shopify dashboard. Enter the merchant's own EasyPost key and receiving address. Use synthetic details and a test key for a rehearsal. Gooper encrypts both values, scoped to this store. The key never goes to the assistant or back to the browser in dashboard data. The first rate request verifies the key. Finish existing purchases before switching accounts.

## One parcel per return

1. Open an approved return and choose **Prepare return label**. Confirm the shopper's actual mailing address and enter packed dimensions in inches and weight in ounces.
2. For cross-border parcels, provide each kind of goods, quantity, country of manufacture, HS code, total line value in USD and total line weight in ounces. Include any applicable filing reference. An authorized person must check and certify these details. Select the customs option for domestic routes that also require declarations.
3. **Get rates** sends the shipment to EasyPost. Review the route, service, amount and currency. Each quote is valid in Gooper for ten minutes. A test key produces preview labels only. A live purchase requires a separate confirmation.
4. Inspect the PDF, verify the carrier accepts the parcel and provide any separate customs forms to the customer. **Attach label and notify customer** adds the label and tracking to Shopify and requests notification. Shopify controls email delivery. The signed-in portal and authorized assistant status checks use Shopify's hosted label.
5. The shopper prints the label, covers previous labels and keeps the drop-off receipt. Receipt and refund stay independent of postage.

Use Shopify's existing manual upload for multiple shipments, unsupported carriers, goods requiring special handling or declarations this form cannot capture. Never buy a replacement when a purchase is uncertain. Check the shipment ID in EasyPost and use **Check existing shipment** to retrieve an existing label. After an ambiguous Shopify response Gooper checks the existing delivery and never automatically sends again. If unresolved, reconcile in both dashboards. Voids and carrier adjustments are handled in EasyPost.

## Design and rollout

The API creates an ordinary prepaid parcel with the customer as origin and the merchant as destination. Carrier-specific return services can reverse addresses or ignore the return flag. A prepaid label can cost money even if unused. No shopper fee is added, no postage is deducted from a refund, and Gooper does not resell postage or pool merchant accounts.

- Apply the additive Prisma migration. A store's connection is removed with its policy. Shipment references are removed on customer redaction and cascade with deleted returns. The app does not persist the shopper's mailing address or the provider PDF.
- Leave `GOOPER_LIVE_POSTAGE` unset or false during testing. This blocks production purchases and shopper notifications. Rate requests still reach the merchant's provider. Use test credentials and synthetic addresses.
- Before enabling live use, verify carrier terms and account fees, privacy disclosures, PDF hosting, customs forms and tracking on representative routes. Rehearse a domestic parcel, an international parcel and an unavailable route using a development store. Verify the downloaded test PDF has the correct direction. Separately test attaching a sample PDF, Shopify notification and authenticated status on disposable QA. Test mode never attaches a provider test label. Only enable production with explicit authorization.
- Disconnect removes the encrypted account data. Data shared with EasyPost and carriers follows their own retention rules.

## Guided setup

Open **Return automation → Set up with Claude or ChatGPT**. Review and copy the interview. Paste the assistant's JSON reply back into the same store to compare proposed terms. Only window, limit, refund timing, shipping fee and restocking percentage can populate the editor. Saving, authorization, directory visibility, collection choices and carrier setup remain separate merchant decisions. No merchant tools are exposed on the shopper connector.

## References

- [EasyPost shipments](https://docs.easypost.com/docs/shipments) and [return direction](https://docs.easypost.com/docs/shipments/returns)
- [Customs declarations](https://docs.easypost.com/docs/customs-infos) and [customs items](https://docs.easypost.com/docs/customs-items)
- [Shopify reverse deliveries](https://shopify.dev/docs/api/admin-graphql/2026-07/mutations/reverseDeliveryCreateWithShipping)
