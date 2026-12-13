import { data, useLoaderData, type LoaderFunctionArgs } from "react-router";
import prisma from "../db.server";
import { privateHeaders } from "../services/customer-security.server";
import { requireInstalledShop } from "../services/customer-session.server";
import { cleanReturnPolicyUrl } from "../services/return-guidance.server";
import "../styles/customer-returns.css";

export const headers = () => privateHeaders;

// Deliberately separate from intake and /returns: even with a customer cookie,
// don't claim a draft, load purchases, evaluate eligibility or register tools.
export async function loader({ params }: LoaderFunctionArgs) {
  const shop = await requireInstalledShop(params.shop || "");
  const policy = await prisma.storePolicy.findUnique({
    where: { shop },
    select: { returnPolicyUrl: true },
  });
  let policyUrl = null;
  if (policy?.returnPolicyUrl) {
    const merchant = await prisma.merchantDirectory.findUnique({
      where: { shop },
      select: { primaryDomain: true },
    });
    try {
      policyUrl = cleanReturnPolicyUrl(policy.returnPolicyUrl, [
        shop,
        ...(merchant ? [merchant.primaryDomain] : []),
      ]);
    } catch {
      // A stale or off-site policy must not prevent a direct store handoff.
    }
  }
  return data({ shop, policyUrl }, { headers: privateHeaders });
}

export default function ManualReturn() {
  const { shop, policyUrl } = useLoaderData<typeof loader>();
  return (
    <main className="customer-returns">
      <header>GOOPER.IO · CUSTOMER RETURNS</header>
      <h1>Ask the store to review your return</h1>
      <p>
        This option skips automated review. Gooper.io hasn’t sent the store a
        message or requested a refund on this page.
      </p>
      <p>
        Use the support contact in your order confirmation or{" "}
        <a href={`https://${shop}/`} rel="noreferrer">
          visit {shop}
        </a>{" "}
        and look for Contact or Help.
        {policyUrl && (
          <>
            {" "}
            You can also check the{" "}
            <a href={policyUrl} rel="noreferrer">
              store’s return policy
            </a>{" "}
            for contact details.
          </>
        )}
      </p>
      <section>
        <h2>What to send the store</h2>
        <p>
          “Please have a person review my return for [item] on order [number]
          instead of using automated review. What should I do next?”
        </p>
        <p>Never share a sign-in code, password or payment details.</p>
      </section>
    </main>
  );
}
