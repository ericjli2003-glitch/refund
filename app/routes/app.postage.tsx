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
import {
  authenticatePlanAdmin,
  planSelectionUrl,
} from "../services/app-plan.server";
import { postagePage, configurePostage } from "../services/postage.server";
import type { Address } from "../services/easypost.server";

export async function loader({ request }: LoaderFunctionArgs) {
  const { session, plan, appHandle } = await authenticatePlanAdmin(request);
  return {
    ...(await postagePage(session.shop, plan)),
    plans: planSelectionUrl(session.shop, appHandle),
  };
}
export async function action({ request }: ActionFunctionArgs) {
  const { session, plan } = await authenticatePlanAdmin(request);
  if (request.method !== "POST") throw new Response(null, { status: 405 });
  return configurePostage(session.shop, plan, await request.formData());
}
export const headers: HeadersFunction = (args) => {
  const h = new Headers(boundary.headers(args));
  h.set("Cache-Control", "private, no-store");
  h.set("Referrer-Policy", "same-origin");
  return h;
};

function Fields({ defaults }: { defaults?: Address | null }) {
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
          />
        </label>
      ))}
    </div>
  );
}

export default function Postage() {
  const { shop, rules, connected, enabled, eligible, plans } =
    useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  return (
    <s-page heading="Automatic return labels">
      <s-button slot="secondary-actions" href="/app">
        Back to returns
      </s-button>
      <div className="pl">
        <style>{styles}</style>
        <header>
          <strong>{shop}</strong>
          <span>
            {connected && enabled && eligible && rules
              ? "Automatic labels on"
              : "Automatic labels off"}
          </span>
        </header>
        {result?.error && <s-banner tone="critical">{result.error}</s-banner>}
        {result?.notice && <s-banner tone="success">{result.notice}</s-banner>}
        <section>
          <h2>One setup for future returns</h2>
          <p>
            After the shopper confirms a return in chat and Shopify approves it,
            Gooper selects the lowest eligible rate, purchases the label and
            asks Shopify to email it. The shopper can also get the printable
            label by checking status in chat.
          </p>
          <p>
            If a shipment falls outside your rules, the shopper follows your
            existing shipping instructions. Refund timing and shopper fees stay
            unchanged.
          </p>
          {connected && (
            <Form method="post">
              <button name="intent" value="disconnect" disabled={busy}>
                Turn off and disconnect
              </button>
            </Form>
          )}
        </section>
        {!enabled && (
          <s-banner tone="info">
            Live postage is currently disabled. No postage will be purchased.
          </s-banner>
        )}
        {!eligible ? (
          <section>
            <h2>Plan with automatic labels required</h2>
            <p>Carrier postage is billed separately by EasyPost.</p>
            <s-link href={plans} target="_top">
              View plans in Shopify
            </s-link>
          </section>
        ) : (
          <Form
            method="post"
            autoComplete="off"
            key={JSON.stringify(rules) + (result?.notice || "")}
          >
            <section>
              <h2>1. Connect your EasyPost account</h2>
              <p>
                Use your own account. The API key stays encrypted in Gooper and
                never goes into chat. Re-enter it to change rules.
              </p>
              <label>
                Production API key
                <input
                  name="apiKey"
                  type="password"
                  autoComplete="new-password"
                  required
                  maxLength={160}
                />
              </label>
              <fieldset>
                <legend>Where all returns go</legend>
                <Fields defaults={rules?.destination} />
              </fieldset>
            </section>
            <section>
              <h2>2. Set spending and routing rules</h2>
              <p>
                The shopper ships from their original order address. Gooper only
                buys a matching service within your cap. The cap covers the
                quoted rate for one parcel per approved return. Duties,
                adjustments and account fees may apply separately.
              </p>
              <div className="pl-grid">
                <label>
                  Maximum per label
                  <input
                    required
                    name="limit"
                    type="number"
                    min="0.01"
                    step="0.01"
                    defaultValue={rules?.limit}
                  />
                </label>
                <label>
                  Rate currency
                  <input
                    required
                    name="currency"
                    placeholder="USD"
                    maxLength={3}
                    defaultValue={rules?.currency}
                  />
                </label>
                <label>
                  Ship from countries
                  <input
                    required
                    name="origins"
                    placeholder="US, CA"
                    defaultValue={rules?.origins.join(", ")}
                  />
                </label>
                <label>
                  Allowed carrier and service pairs
                  <input
                    required
                    name="services"
                    placeholder="USPS:GroundAdvantage, UPS:Ground"
                    defaultValue={rules?.services.join(", ")}
                  />
                </label>
              </div>
              <p>
                Use comma-separated two-letter country codes and exact EasyPost
                carrier and service names. Only include lanes and goods your
                account supports.
              </p>
            </section>
            <section>
              <h2>3. Standard return box</h2>
              <p>
                Gooper combines Shopify item weights with your packaging weight.
                Set limits for what fits in one box. Missing weights or
                oversized returns skip automatic postage.
              </p>
              <div className="pl-grid">
                {(
                  [
                    ["length", "Length (in)"],
                    ["width", "Width (in)"],
                    ["height", "Height (in)"],
                    ["tare", "Empty packaging (oz)"],
                    ["maxWeight", "Maximum packed weight (oz)"],
                    ["maxItems", "Maximum units per box"],
                  ] as const
                ).map(([key, label]) => (
                  <label key={key}>
                    {label}
                    <input
                      type="number"
                      min={key === "maxItems" ? 1 : 0.001}
                      step={key === "maxItems" ? 1 : 0.001}
                      required
                      name={key}
                      defaultValue={rules?.[key]}
                    />
                  </label>
                ))}
              </div>
            </section>
            <section>
              <h2>4. International returns</h2>
              <p>
                Leave blank for domestic routes. International automation
                requires accurate product titles, HS codes, country of
                manufacture, phone and USD line values in Shopify. Only
                authorize paperless routes that require no additional
                declarations or separate forms.
              </p>
              <label>
                Authorized customs signer
                <input name="signer" defaultValue={rules?.signer} />
              </label>
              <label>
                <input name="certify" type="checkbox" value="yes" /> I authorize
                certification of returned goods using this catalog and these
                order values for my approved international routes.
              </label>
            </section>
            <section>
              <h2>Authorize automatic purchases</h2>
              <label>
                <input type="checkbox" required name="authorize" value="yes" />{" "}
                I authorize Gooper to share shipping details and purchase
                prepaid labels on this EasyPost account without further approval
                under these rules. All eligible products are ordinary
                unrestricted goods and fit the configured package limits.
              </label>
              <p>
                Keep your shipping instructions current for shipments outside
                these rules.
              </p>
              <button
                name="intent"
                value="enable"
                disabled={busy}
                className="primary"
              >
                {connected
                  ? "Update automatic label rules"
                  : "Enable automatic labels"}
              </button>
            </section>
          </Form>
        )}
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
