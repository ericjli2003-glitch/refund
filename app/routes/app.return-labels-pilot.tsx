import { useState } from "react";
import type { LoaderFunctionArgs } from "react-router";
import {
  LABEL_TIERS,
  labelPilotEnabled,
  pilotMonthlyFloorCents,
  simulateLabel,
} from "../return-label-pilot";
import { authenticate } from "../shopify.server";

export async function loader({ request }: LoaderFunctionArgs) {
  if (!labelPilotEnabled()) throw new Response("Not found", { status: 404 });
  await authenticate.admin(request);
  return null;
}

export default function ReturnLabelsPilot() {
  const [tierIndex, setTier] = useState(0);
  const [mode, setMode] = useState<"merchant_carrier" | "managed">("merchant_carrier");
  const [used, setUsed] = useState(0);
  const [reserved, setReserved] = useState(0);
  const [carrier, setCarrier] = useState<"standard" | "remote" | "oversized" | "unknown">("standard");
  const [rate, setRate] = useState(1200);
  const [cap, setCap] = useState(2200);
  const [overage, setOverage] = useState(false);
  const [overageCap, setOverageCap] = useState(0);
  const [paid, setPaid] = useState(true);
  const [status, setStatus] = useState<"not_issued" | "issued" | "accepted" | "in_transit" | "delivered">("not_issued");
  const [domestic, setDomestic] = useState(true);
  const tier = LABEL_TIERS[tierIndex];
  const example = simulateLabel({
    mode, tier, used, reserved, overageCap, overageApproved: overage, paidCycle: paid, labelStatus: status, capCents: cap,
    parcel: { fromCountry: "CA", toCountry: domestic ? "CA" : "US", classification: carrier, rateCents: rate },
  });
  const floor = pilotMonthlyFloorCents(tier, rate, 100, 25);
  return (
    <s-page heading="Canada return labels pilot">
      <s-banner heading="Simulation only" tone="warning">
        No carrier connections, shipping labels, customer data, or Shopify charges are created here.
        Example rates are planning inputs, not quotes. Gooper-managed postage requires written authorization.
      </s-banner>
      <s-section heading="Label plans">
        <ul>{LABEL_TIERS.map((entry) => <li key={entry.name}>{entry.name}: {entry.included.toLocaleString()} labels per billing cycle ({entry.channel})</li>)}</ul>
        <p>Merchant account: the carrier bills the merchant. Managed: allowances and approved overages would be billed through Shopify.</p>
      </s-section>
      <s-section heading="Try a shipment">
        <div style={{ display: "grid", gap: "12px", maxWidth: 540 }}>
          <label>Mode <select value={mode} onChange={(e) => setMode(e.currentTarget.value as typeof mode)}>
            <option value="merchant_carrier">Merchant carrier account</option>
            <option value="managed">Gooper-managed (simulation)</option>
          </select></label>
          <label>Tier <select value={tierIndex} onChange={(e) => setTier(Number(e.currentTarget.value))}>{LABEL_TIERS.map((entry, index) =>
            <option value={index} key={entry.name}>{entry.name}</option>)}</select></label>
          <label><input type="checkbox" checked={domestic} onChange={(e) => setDomestic(e.currentTarget.checked)} /> Canadian domestic shipment</label>
          <label>Parcel <select value={carrier} onChange={(e) => setCarrier(e.currentTarget.value as typeof carrier)}>
            {["standard", "remote", "oversized", "unknown"].map((entry) => <option key={entry}>{entry}</option>)}
          </select></label>
          <label>Simulated carrier quote (CAD cents) <input type="number" value={rate} onChange={(e) => setRate(Number(e.currentTarget.value))} /></label>
          <label>Per-parcel cap (CAD cents) <input type="number" value={cap} onChange={(e) => setCap(Number(e.currentTarget.value))} /></label>
          <label>Labels used this cycle <input type="number" min="0" value={used} onChange={(e) => setUsed(Number(e.currentTarget.value))} /></label>
          <label>Labels issued but not scanned <input type="number" min="0" value={reserved} onChange={(e) => setReserved(Number(e.currentTarget.value))} /></label>
          <label><input type="checkbox" checked={paid} onChange={(e) => setPaid(e.currentTarget.checked)} /> Active paid Shopify cycle</label>
          <label><input type="checkbox" checked={overage} onChange={(e) => setOverage(e.currentTarget.checked)} /> Merchant approved overages</label>
          <label>Approved overage limit <input type="number" min="0" value={overageCap} onChange={(e) => setOverageCap(Number(e.currentTarget.value))} /></label>
          <label>Test tracking status <select value={status} onChange={(e) => setStatus(e.currentTarget.value as typeof status)}>
            {["not_issued", "issued", "accepted", "in_transit", "delivered"].map((entry) => <option key={entry}>{entry}</option>)}
          </select></label>
        </div>
        <div role="status">
          <p><strong>{example.status === "ready" ? "Would issue a label" : example.status === "existing" ? "Would reuse existing label" : "Merchant review"}</strong>: {example.reason}</p>
          {example.status === "existing" && <p>Tracking: {example.trackingStatus.replaceAll("_", " ")}.</p>}
        </div>
        {mode === "managed" && floor !== null && <p>Illustrative monthly price floor at full usage: {new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD" }).format(floor / 100)}. Uses the input as cautious postage cost, CAD $1 handling per label, and 25% target margin, excluding taxes, credits, currency conversion and platform fees. Not a selling price.</p>}
      </s-section>
    </s-page>
  );
}
