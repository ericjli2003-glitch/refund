export const LABEL_TIERS = [
  { name: "Starter", included: 10, channel: "public pilot" },
  { name: "Growth", included: 100, channel: "public pilot" },
  { name: "Scale", included: 1_000, channel: "private plan" },
  { name: "High Volume", included: 5_000, channel: "private plan" },
] as const;

export type LabelTier = (typeof LABEL_TIERS)[number];

export function labelPilotEnabled(env = process.env) {
  return (env.NODE_ENV === "development" || env.NODE_ENV === "test") &&
    env.GOOPER_RETURN_LABEL_PILOT === "1";
}

type Parcel = {
  fromCountry: string;
  toCountry: string;
  classification: "standard" | "remote" | "oversized" | "unknown";
  rateCents: number;
};

type Scenario = {
  mode: "merchant_carrier" | "managed";
  tier: LabelTier;
  labelStatus: "not_issued" | "issued" | "accepted" | "in_transit" | "delivered";
  parcel: Parcel;
  capCents: number;
  used: number;
  reserved: number;
  paidCycle: boolean;
  overageApproved: boolean;
  overageCap: number;
};

const review = (reason: string) => ({ status: "review" as const, reason });

export function simulateLabel(s: Scenario) {
  if (s.labelStatus !== "not_issued") return {
    status: "existing" as const, trackingStatus: s.labelStatus,
    reason: "Reuse the same label. Never purchase or meter it again from a retry.",
  };
  if (s.parcel.fromCountry !== "CA" || s.parcel.toCountry !== "CA")
    return review("Only domestic Canadian returns qualify for this pilot.");
  if (s.parcel.classification !== "standard")
    return review("Unknown, remote, or oversized shipments need a merchant quote.");
  if (!Number.isSafeInteger(s.parcel.rateCents) || s.parcel.rateCents <= 0 ||
      !Number.isSafeInteger(s.capCents) || s.capCents <= 0 ||
      s.parcel.rateCents > s.capCents)
    return review("Carrier quote is missing or above the merchant’s per-parcel cap.");
  if (s.mode === "merchant_carrier") return {
    status: "ready" as const,
    reason: "Simulation: use the merchant carrier account. The carrier bills that account.",
    tierCost: "carrier_account" as const,
  };
  if (!s.paidCycle)
    return review("Managed labels are off outside an active paid billing cycle.");
  if (![s.used, s.reserved, s.overageCap].every((value) => Number.isSafeInteger(value) && value >= 0) ||
      !Number.isSafeInteger(s.used + s.reserved))
    return review("The billing-cycle allowance could not be verified.");
  const committed = s.used + s.reserved;
  if (committed < s.tier.included) return {
    status: "ready" as const,
    tierCost: "included" as const,
    reason: "Simulation: reserve one included label. An unused label is not a billable event.",
  };
  if (!s.overageApproved || committed >= s.tier.included + s.overageCap)
    return review("Included allowance or approved overage limit reached. Ask the merchant before issuing another label.");
  return {
    status: "ready" as const,
    tierCost: "overage" as const,
    reason: "Simulation: reserve one approved overage. Meter only the first carrier acceptance.",
  };
}

export function pilotMonthlyFloorCents(
  tier: LabelTier,
  cautiousPostageCents: number,
  handlingCents: number,
  targetMarginPct: number,
) {
  if (![cautiousPostageCents, handlingCents, targetMarginPct].every(Number.isSafeInteger) ||
      cautiousPostageCents <= 0 || handlingCents < 0 || targetMarginPct < 0 || targetMarginPct >= 100)
    return null;
  const floor = Math.ceil(tier.included * (cautiousPostageCents + handlingCents) * 100 / (100 - targetMarginPct));
  return Number.isSafeInteger(floor) ? floor : null;
}
