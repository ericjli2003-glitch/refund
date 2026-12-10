import { createHash } from "node:crypto";

export const RETURN_LABEL_METERS = {
  merchant_carrier: "return_label_used",
  managed_overage: "return_label_overage",
} as const;

type Funding = "merchant_carrier" | "managed_included" | "managed_overage";
type BillingContext = {
  shopId: string;
  labelId: string;
  allocation: Funding;
  carrierStatus: "issued" | "accepted" | "in_transit" | "delivered";
  // From the persisted first qualifying carrier scan, not the retry time.
  acceptedAt: string | null;
  cycle: { startsAt: string; endsAt: string } | null;
  merchantApproved: boolean;
  managedContractApproved: boolean;
  meterEnabled: boolean;
};

// Pure preparation for a future Shopify App Events outbox. No side effects,
// Shopify access token, endpoint, postage amount, or live sending in the pilot.
export function prepareReturnLabelUsage(input: BillingContext, now = Date.now()) {
  if (!input.acceptedAt || input.carrierStatus === "issued")
    return { status: "awaiting_carrier" as const };
  if (!input.merchantApproved ||
      (input.allocation !== "merchant_carrier" && !input.managedContractApproved))
    return { status: "approval_required" as const };
  const accepted = Date.parse(input.acceptedAt);
  const starts = input.cycle ? Date.parse(input.cycle.startsAt) : NaN;
  const ends = input.cycle ? Date.parse(input.cycle.endsAt) : NaN;
  if (![accepted, starts, ends, now].every(Number.isFinite) ||
      accepted < starts || accepted >= ends || now < starts || now >= ends ||
      accepted > now + 300_000)
    return { status: "outside_paid_cycle" as const };
  if (input.allocation === "managed_included") return { status: "included" as const };
  if (!input.meterEnabled)
    return { status: "meter_not_enabled" as const };
  // The event uses only the merchant's Shopify ID and a digest of the pilot
  // label ID; never include the PDF URL, address, postage, or shopper details.
  if (!/^gid:\/\/shopify\/Shop\/[1-9][0-9]*$/.test(input.shopId) ||
      !/^[a-zA-Z0-9_-]{1,120}$/.test(input.labelId))
    return { status: "invalid_reference" as const };
  return {
    status: "ready_for_outbox" as const,
    event: {
      shop_id: input.shopId,
      event_handle: RETURN_LABEL_METERS[input.allocation],
      timestamp: new Date(accepted).toISOString(),
      // Permanent per shop and label. A conflicting reallocation/retry cannot
      // create a second Shopify charge after the first event is accepted.
      idempotency_key: createHash("sha256")
        .update(`return-label-used:${input.shopId}:${input.labelId}`).digest("hex"),
      attributes: { value: 1 },
    },
  };
}
