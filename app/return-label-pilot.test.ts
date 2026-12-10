import assert from "node:assert/strict";
import test from "node:test";
import { LABEL_TIERS, labelPilotEnabled, pilotMonthlyFloorCents, simulateLabel } from "./return-label-pilot";

const base: Parameters<typeof simulateLabel>[0] = {
  mode: "managed",
  tier: LABEL_TIERS[0],
  parcel: { fromCountry: "CA", toCountry: "CA", classification: "standard", rateCents: 1200 },
  capCents: 2200,
  used: 9,
  reserved: 0,
  paidCycle: true,
  overageApproved: false,
  overageCap: 0,
  labelStatus: "not_issued",
};

test("pilot is opt-in and disabled in production even with the flag", () => {
  assert.equal(labelPilotEnabled({ NODE_ENV: "production", GOOPER_RETURN_LABEL_PILOT: "1" }), false);
  assert.equal(labelPilotEnabled({ NODE_ENV: "development" }), false);
  assert.equal(labelPilotEnabled({ NODE_ENV: "development", GOOPER_RETURN_LABEL_PILOT: "1" }), true);
});

test("all four requested label allowances have a full-usage cost floor", () => {
  assert.deepEqual(LABEL_TIERS.map((tier) => tier.included), [10, 100, 1000, 5000]);
  assert.equal(pilotMonthlyFloorCents(LABEL_TIERS[0], 1200, 100, 25), 17334);
  assert.equal(pilotMonthlyFloorCents(LABEL_TIERS[3], 1200, 100, 25), 8666667);
  assert.equal(pilotMonthlyFloorCents(LABEL_TIERS[0], 0, 100, 25), null);
  assert.equal(pilotMonthlyFloorCents(LABEL_TIERS[0], 1200, 100, 100), null);
});

test("managed allowance reserves pending labels and meters only approved overages", () => {
  const included = simulateLabel(base);
  assert.equal(included.status === "ready" && included.tierCost, "included");
  assert.match(included.reason, /unused label is not a billable event/);
  assert.equal(simulateLabel({ ...base, reserved: 1 }).status, "review");
  const overage = simulateLabel({ ...base, reserved: 1, overageApproved: true, overageCap: 1 });
  assert.equal(overage.status === "ready" && overage.tierCost, "overage");
  assert.match(overage.reason, /first carrier acceptance/);
  assert.equal(simulateLabel({ ...base, reserved: 2, overageApproved: true, overageCap: 1 }).status, "review");
  assert.equal(simulateLabel({ ...base, paidCycle: false }).status, "review");
});

test("unknown, remote, oversized, cross-border and over-cap routes do not auto-issue", () => {
  for (const classification of ["remote", "oversized", "unknown"] as const) {
    assert.equal(simulateLabel({ ...base, parcel: { ...base.parcel, classification } }).status, "review");
  }
  assert.equal(simulateLabel({ ...base, parcel: { ...base.parcel, toCountry: "US" } }).status, "review");
  assert.equal(simulateLabel({ ...base, parcel: { ...base.parcel, rateCents: 2201 } }).status, "review");
  assert.equal(simulateLabel({ ...base, used: NaN }).status, "review");
});

test("a merchant carrier account stays separate from managed usage", () => {
  const result = simulateLabel({ ...base, mode: "merchant_carrier", used: 10, paidCycle: false });
  assert.equal(result.status === "ready" && result.tierCost, "carrier_account");
  assert.match(result.reason, /carrier bills that account/);
});

test("an already-issued label is reused even after allowance is exhausted", () => {
  const result = simulateLabel({ ...base, used: 500, labelStatus: "in_transit" });
  assert.equal(result.status === "existing" && result.trackingStatus, "in_transit");
  assert.match(result.reason, /Never purchase or meter it again/);
});
