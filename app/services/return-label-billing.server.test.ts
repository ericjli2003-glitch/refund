import assert from "node:assert/strict";
import test from "node:test";
import { prepareReturnLabelUsage } from "./return-label-billing.server";

const fixture: Parameters<typeof prepareReturnLabelUsage>[0] = {
  shopId: "gid://shopify/Shop/123",
  labelId: "return-label-4",
  allocation: "merchant_carrier",
  carrierStatus: "accepted",
  acceptedAt: "2026-12-07T11:00:00Z",
  cycle: { startsAt: "2026-12-01T00:00:00Z", endsAt: "2027-01-01T00:00:00Z" },
  merchantApproved: true,
  managedContractApproved: false,
  meterEnabled: true,
};
const now = Date.parse("2026-12-07T12:00:00Z");

test("only a qualifying carrier scan prepares a single-unit Shopify event", () => {
  assert.equal(prepareReturnLabelUsage({ ...fixture, carrierStatus: "issued" }, now).status, "awaiting_carrier");
  const first = prepareReturnLabelUsage(fixture, now);
  assert.equal(first.status, "ready_for_outbox");
  assert.ok(first.status === "ready_for_outbox");
  assert.deepEqual(first.event.attributes, { value: 1 });
  assert.equal(first.event.event_handle, "return_label_used");
  assert.equal(first.event.idempotency_key.length, 64);
  assert.deepEqual(prepareReturnLabelUsage({ ...fixture, carrierStatus: "delivered" }, now + 1), first);
  assert.equal(first.event.timestamp, "2026-12-07T11:00:00.000Z");
});

test("included managed labels do not create an extra fee, and overages require approval", () => {
  assert.equal(prepareReturnLabelUsage({ ...fixture, allocation: "managed_overage" }, now).status, "approval_required");
  const approved = { ...fixture, managedContractApproved: true };
  assert.equal(prepareReturnLabelUsage({ ...approved, allocation: "managed_included" }, now).status, "included");
  const overage = prepareReturnLabelUsage({ ...approved, allocation: "managed_overage" }, now);
  assert.ok(overage.status === "ready_for_outbox");
  assert.equal(overage.event.event_handle, "return_label_overage");
  const base = prepareReturnLabelUsage(fixture, now);
  assert.ok(base.status === "ready_for_outbox");
  assert.equal(overage.event.idempotency_key, base.event.idempotency_key);
});

test("no usage in trial, closed cycle, or without merchant consent and an enabled meter", () => {
  assert.equal(prepareReturnLabelUsage({ ...fixture, cycle: null }, now).status, "outside_paid_cycle");
  assert.equal(prepareReturnLabelUsage(fixture, Date.parse("2027-01-01T00:00:00Z")).status, "outside_paid_cycle");
  assert.equal(prepareReturnLabelUsage({ ...fixture, acceptedAt: "2026-12-07T12:06:01Z" }, now).status, "outside_paid_cycle");
  assert.equal(prepareReturnLabelUsage({ ...fixture, merchantApproved: false }, now).status, "approval_required");
  assert.equal(prepareReturnLabelUsage({ ...fixture, meterEnabled: false }, now).status, "meter_not_enabled");
  assert.equal(prepareReturnLabelUsage({ ...fixture, labelId: "buyer@example.test" }, now).status, "invalid_reference");
});
