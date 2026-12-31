import { useState } from "react";
import {
  Form,
  useActionData,
  useLoaderData,
  useNavigation,
  type HeadersFunction,
  type LoaderFunctionArgs,
  type ActionFunctionArgs,
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticatePlanAdmin } from "../services/app-plan.server";
import { postagePage, postageAction } from "../services/postage.server";
import type { Address } from "../services/easypost.server";

const returnKey = (request: Request) =>
  new URL(request.url).searchParams.get("return") || "";
export async function loader({ request }: LoaderFunctionArgs) {
  const { session } = await authenticatePlanAdmin(request);
  return postagePage(session.shop, returnKey(request));
}
export async function action({ request }: ActionFunctionArgs) {
  const { session, admin } = await authenticatePlanAdmin(request);
  if (request.method !== "POST") throw new Response(null, { status: 405 });
  return postageAction(
    { shop: session.shop, admin },
    returnKey(request),
    await request.formData(),
  );
}
export const headers: HeadersFunction = (args) => {
  const h = new Headers(boundary.headers(args));
  h.set("Cache-Control", "private, no-store");
  h.set("Referrer-Policy", "same-origin");
  return h;
};

function Fields({
  defaults,
  onCountry,
}: {
  defaults?: Address | null;
  onCountry?: (value: string) => void;
}) {
  return (
    <div className="pl-grid">
      {(
        [
          ["name", "Full name or company"],
          ["phone", "Phone with country code"],
          ["street1", "Street address"],
          ["street2", "Unit or suite (optional)"],
          ["city", "City"],
          ["state", "State or province, if applicable"],
          ["zip", "Postal code, if applicable"],
          ["country", "Country code (e.g. CA)"],
          ["email", "Email for carrier (optional)"],
        ] as const
      ).map(([key, label]) => (
        <label key={key}>
          {label}
          <input
            name={key}
            required={!["state", "street2", "zip", "email"].includes(key)}
            type={key === "email" ? "email" : "text"}
            maxLength={key === "country" ? 2 : 100}
            defaultValue={defaults?.[key] || ""}
            onChange={
              key === "country"
                ? (e) => onCountry?.(e.currentTarget.value.trim().toUpperCase())
                : undefined
            }
          />
        </label>
      ))}
    </div>
  );
}
function Customs() {
  const [lines, change] = useState(1);
  return (
    <fieldset>
      <legend>Customs · returned goods</legend>
      <p>
        Enter actual totals for each type of item. Use the manual option for
        restricted goods, special filings or tax IDs this form cannot capture.
      </p>
      {Array.from({ length: lines }, (_, i) => (
        <div key={i}>
          <strong>Item {i + 1}</strong>
          <div className="pl-grid">
            {(
              [
                ["description", "Specific description"],
                ["quantity", "Quantity"],
                ["origin_country", "Made in (country code)"],
                ["hs_tariff_number", "HS code (6–12 digits)"],
                ["value", "Line value (USD)"],
                ["itemWeight", "Line weight (oz)"],
              ] as const
            ).map(([key, title]) => (
              <label key={key}>
                {title}
                <input
                  name={key}
                  required
                  maxLength={key === "origin_country" ? 2 : 100}
                />
              </label>
            ))}
          </div>
        </div>
      ))}
      <div className="pl-row">
        <button
          type="button"
          disabled={lines === 50}
          onClick={() => change(lines + 1)}
        >
          Add another item
        </button>
        {lines > 1 && (
          <button type="button" onClick={() => change(lines - 1)}>
            Remove last
          </button>
        )}
      </div>
      <div className="pl-grid">
        <label>
          Authorized signer
          <input name="signer" required />
        </label>
        <label>
          Export filing reference or exemption, if applicable
          <input name="filing" />
        </label>
      </div>
      <label>
        <input name="certify" type="checkbox" value="yes" required /> I am
        authorized to certify this declaration. These details are accurate and
        complete. I have checked restrictions, duties and required documents for
        this route.
      </label>
    </fieldset>
  );
}

export default function Postage() {
  const { shop, id, order, destination, enabled, connected } =
    useLoaderData<typeof loader>();
  const data = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  const [country, setCountry] = useState("");
  const [extra, setExtra] = useState(false);
  const international =
    country.length === 2 && country !== destination?.country;
  const [changed, setChanged] = useState<typeof data>();
  const quote = data !== changed ? data?.quote : undefined;
  const label = data?.label;
  const pending = order?.state === "BUYING" || order?.state === "SENDING";
  return (
    <s-page heading={order ? "Return label · " + order.name : "Return labels"}>
      <s-button slot="secondary-actions" href="/app">
        Back to returns
      </s-button>
      <div className="pl" key={id}>
        <style>{styles}</style>
        <header>
          <strong>{shop}</strong>
          <span>
            {enabled ? "Live purchases available" : "Test purchases only"}
          </span>
        </header>
        {data?.error && (
          <s-banner tone="critical" heading="Check the return">
            {data.error}
          </s-banner>
        )}
        {data?.notice && <s-banner tone="success">{data.notice}</s-banner>}
        {id && !order && (
          <s-banner tone="warning">Return unavailable for this store.</s-banner>
        )}
        {order?.state === "SENT" && (
          <s-banner tone="success">
            Label attached in Shopify. Customers can check their return status
            for the label.
          </s-banner>
        )}
        {order?.shipment && (
          <section>
            <h2>Existing shipment</h2>
            <p>EasyPost · {order.shipment}</p>
            {pending && (
              <p>
                Confirmation pending. Check this shipment before taking further
                action. Gooper will never buy a second label for it.
              </p>
            )}
            {!label && destination && order.state !== "SENT" && (
              <Form method="post">
                <button name="intent" value="review" disabled={busy}>
                  Check existing shipment
                </button>
              </Form>
            )}
          </section>
        )}
        {label && (
          <section>
            <h2>
              {label.test
                ? "Test label · do not ship"
                : "Check the label before sending"}
            </h2>
            <p>Tracking · {label.tracking}</p>
            <a target="_blank" rel="noreferrer" href={label.url}>
              Open printable PDF ↗
            </a>
            {label.documents.map((d, i) => (
              <p key={i}>
                {d.url ? (
                  <a target="_blank" rel="noreferrer" href={d.url}>
                    {d.name} ↗
                  </a>
                ) : (
                  d.name + " · open in EasyPost"
                )}
              </p>
            ))}
            {label.test ? (
              <p>
                No customer notification or live postage. Test labels are for
                preview only.
              </p>
            ) : (
              <Form method="post">
                <input type="hidden" name="shipment" value={label.shipment} />
                <p>
                  Shopify sends the label and tracking. Send any separate
                  paperwork to the customer yourself before continuing.
                </p>
                <label>
                  <input type="checkbox" name="reviewed" value="yes" required />{" "}
                  I checked both addresses, the parcel and the label, and
                  provided all required customs documents.
                </label>
                <button
                  className="primary"
                  name="intent"
                  value="send"
                  disabled={busy || !enabled}
                >
                  Attach label and notify customer
                </button>
              </Form>
            )}
          </section>
        )}
        {quote && (
          <section>
            <h2>Choose a prepaid service</h2>
            <p>From {quote.from}</p>
            <p>To {quote.to}</p>
            <p>{quote.parcel}</p>
            <p>
              {quote.test
                ? "Test rates only. No charge or notification."
                : "EasyPost charges your account. Carrier adjustments, duties and account fees may apply. The shopper’s refund stays unchanged."}{" "}
              Rates expire in 10 minutes.
            </p>
            <Form method="post">
              {quote.rates.map(({ rate, token }) => (
                <label key={rate.id} className="pl-rate">
                  <input type="radio" name="token" required value={token} />
                  <span>
                    {rate.carrier} · {rate.service}
                  </span>
                  <strong>
                    {rate.currency} {rate.rate}
                  </strong>
                </label>
              ))}
              <label>
                <input type="checkbox" required name="confirm" value="yes" />{" "}
                {quote.test
                  ? "Use the selected test rate."
                  : "I confirm these shipment details and authorize this postage purchase at the selected rate."}
              </label>
              <button
                name="intent"
                value="buy"
                className="primary"
                disabled={busy || (!enabled && !quote.test)}
              >
                {quote.test ? "Create test PDF" : "Buy selected label"}
              </button>
              {!enabled && !quote.test && (
                <p>
                  Live purchases are off. Use an EasyPost test account for
                  previews.
                </p>
              )}
            </Form>
          </section>
        )}
        {order && !order.state && destination && (
          <section>
            <h2>Send a parcel back to {destination.name}</h2>
            <p>
              {[
                destination.street1,
                destination.street2,
                destination.city,
                destination.state,
                destination.zip,
                destination.country,
              ]
                .filter(Boolean)
                .join(", ")}
            </p>
            <Form
              method="post"
              autoComplete="off"
              onChange={() => setChanged(data)}
            >
              <fieldset>
                <legend>Shopper’s shipping address</legend>
                <p>
                  Confirm where the customer will mail the parcel. Only use
                  details authorized for this return.
                </p>
                <Fields onCountry={setCountry} />
              </fieldset>
              <fieldset>
                <legend>One packed box</legend>
                <div className="pl-grid">
                  {["length", "width", "height", "weight"].map((k) => (
                    <label key={k}>
                      {k[0].toUpperCase() + k.slice(1)} (
                      {k === "weight" ? "oz" : "in"})
                      <input
                        name={k}
                        type="number"
                        min="0.001"
                        step="0.001"
                        required
                      />
                    </label>
                  ))}
                </div>
                <label>
                  <input type="checkbox" name="ordinary" required value="yes" />{" "}
                  These goods can travel as a standard parcel with no special
                  handling.
                </label>
                {!international && (
                  <label>
                    <input
                      type="checkbox"
                      name="customs"
                      value="yes"
                      checked={extra}
                      onChange={(e) => setExtra(e.currentTarget.checked)}
                    />{" "}
                    This domestic route requires customs paperwork.
                  </label>
                )}
              </fieldset>
              {(international || extra) && <Customs />}
              <p>
                Requesting rates shares the addresses and package details with
                EasyPost and its carriers. No postage is purchased yet.
              </p>
              <button
                className="primary"
                name="intent"
                value="quote"
                disabled={busy}
              >
                Get rates
              </button>
            </Form>
          </section>
        )}
        <section>
          <details key={JSON.stringify(destination)} open={!destination || !id}>
            <summary>
              <strong>
                {connected ? "Manage EasyPost connection" : "Set up EasyPost"}
              </strong>
            </summary>
            <p>
              Buy prepaid return labels on your own account for supported
              domestic and international routes. Use a test key with sample data
              first. Never paste a key into chat.
            </p>
            <Form method="post" autoComplete="off">
              <label>
                EasyPost API key
                <input
                  key={data?.notice ?? "new"}
                  name="apiKey"
                  type="password"
                  required
                  autoComplete="new-password"
                  maxLength={160}
                />
              </label>
              <fieldset>
                <legend>Where returns go</legend>
                <Fields defaults={destination} />
              </fieldset>
              <button
                className="primary"
                name="intent"
                value="connect"
                disabled={busy}
              >
                {connected
                  ? "Update account and address"
                  : "Save account and address"}
              </button>
            </Form>
            {connected && (
              <Form method="post">
                <p>
                  Changing accounts or disconnecting may prevent access to
                  pending shipments. Finish those first.
                </p>
                <button name="intent" value="disconnect" disabled={busy}>
                  Disconnect EasyPost
                </button>
              </Form>
            )}
          </details>
        </section>
        <p role="status">
          {busy
            ? "Checking details…"
            : "For multiple boxes, restricted goods or unsupported routes, add a label directly in Shopify. Check for existing postage first."}
        </p>
        <s-link href="/app">Back to returns</s-link>
      </div>
    </s-page>
  );
}
const styles = `
.pl{max-width:780px;margin:0 auto;padding-bottom:36px;display:grid;gap:16px;color:#303030;font:14px/1.5 system-ui,sans-serif}
.pl header,.pl-row,.pl-rate{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.pl header{justify-content:space-between}.pl header span{background:#e1ecff;color:#194274;padding:4px 10px;border-radius:18px;font-size:12px;font-weight:600}
.pl section{border:1px solid #dedede;border-radius:14px;padding:20px;background:white;box-shadow:0 1px 3px #0001}
.pl h2,.pl legend,.pl summary{font-weight:650;font-size:16px;margin:0;padding:0}
.pl p{margin:8px 0;color:#555;overflow-wrap:anywhere}.pl a{color:#005bd3}
.pl fieldset{border:none;border-top:1px solid #eee;margin:18px 0;padding:8px 0;min-width:0}
.pl fieldset legend{padding-right:10px}
.pl form{display:grid;gap:12px;margin-top:14px}
.pl-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,230px),1fr));gap:12px;margin:12px 0}
.pl input:not([type=checkbox],[type=radio]){box-sizing:border-box;display:block;width:100%;margin-top:4px;font:inherit;padding:8px;border:1px solid #888;border-radius:8px}
.pl button,.pl-rate{border:1px solid #ccc;border-radius:9px;padding:10px 14px;background:white;font:inherit;cursor:pointer;justify-self:start}
.pl-rate{justify-self:stretch}.pl-rate strong{margin-left:auto}.pl-rate:has(:checked){border-color:#005bd3;background:#f1f6ff}
.pl button.primary{background:#222;color:white;font-weight:600;border-color:#111}
.pl button:disabled{opacity:.55;cursor:wait}.pl summary{cursor:pointer}
`;
