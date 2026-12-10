import type { MetaFunction } from "react-router";
import { useLoaderData } from "react-router";

import { PublicShell } from "../components/PublicShell";
import { publicSupportEmail } from "../services/email.server";
import styles from "../styles/public.module.css";

export const meta: MetaFunction = () => [{ title: "Privacy | Gooper.io" }];

export const loader = async () => ({ supportEmail: publicSupportEmail() });

export default function Privacy() {
  const { supportEmail } = useLoaderData<typeof loader>();

  return (
    <PublicShell>
      <main className={styles.legal}>
        <p className={styles.eyebrow}>Legal</p>
        <h1>Privacy policy</h1>
        <p className={styles.updated}>Updated December 2026</p>

        <p>
          Gooper.io helps Shopify merchants offer customer-confirmed returns
          through compatible AI assistants. This policy explains the data the
          app uses to provide that service.
        </p>

        <h2>Information we process</h2>
        <ul>
          <li>
            Merchant account and shop information, including the shop domain,
            Shopify session, access scopes, and configured return policy.
          </li>
          <li>
            Return records, including Shopify order, line-item, return, and
            refund identifiers, quantities, status, amount, currency, and
            timestamps.
          </li>
          <li>
            A keyed hash of the customer identifier. Gooper.io does not store
            the raw customer identifier in its operational return records.
          </li>
          <li>
            If you connect an assistant, we store the shopping email you choose
            to verify, encrypted, and a keyed hash for matching it. We use that
            email to find orders or verify a connection, not for marketing.
          </li>
          <li>
            Technical records needed for security, webhook deduplication,
            idempotency, troubleshooting, and compliance requests.
          </li>
        </ul>

        <h2>How we use information</h2>
        <p>
          We use this information to authenticate shops and customers, determine
          return eligibility, calculate and submit confirmed returns, reconcile
          Shopify status updates, prevent duplicate refunds, support merchants,
          protect the service, and meet legal obligations.
        </p>

        <h2>Merchant discovery records</h2>
        <p>
          When a store cannot be found, Gooper.io may retain its business name
          or domain, issue category, source, and timestamps for private service
          improvement and merchant opportunity review. These records are not
          shared with merchants and do not trigger outreach. They exclude
          customer identifiers, order/item details, conversation text, and URL
          paths or queries. Reports are grouped by merchant per day, remain
          unverified, and expire after 90 days; expired records are removed
          during subsequent reporting activity.
        </p>
        <h2>Customer authentication and payments</h2>
        <p>
          Customer Account access tokens are used to validate the request and
          read the authenticated customer&apos;s eligible order information.
          They are not stored in Gooper.io&apos;s return records. Gooper.io does
          not collect debit or credit card numbers. Shopify and the
          merchant&apos;s payment provider process refunds to the original
          payment method.
        </p>
        <p>
          The customer return portal stores access tokens encrypted in a
          separate, short-lived session. The browser receives an opaque,
          HttpOnly session cookie, not the token. Portal sessions expire within
          four hours and are removed on sign-out, expiry cleanup, applicable
          redaction requests, or app uninstall.
        </p>

        <h2>Sharing and service providers</h2>
        <p>
          Information is shared with Shopify when needed to operate the app. We
          use infrastructure providers to host the app and database and may use
          Resend to deliver verification emails. If you authorize an AI
          assistant, Gooper.io shares the order and item details needed for your
          return with that assistant. The assistant provider processes that
          information under its own policies. We do not sell personal
          information or use it for cross-context behavioral advertising.
        </p>

        <h2>Retention and deletion</h2>
        <p>
          We retain records only as long as needed to operate, secure, and
          support the service or meet legal obligations. Gooper.io processes
          Shopify&apos;s mandatory customer data request, customer redaction,
          and shop redaction webhooks. Local shop data is also deleted when the
          app receives an uninstall webhook.
        </p>

        <h2>Security</h2>
        <p>
          We use access controls, signed webhook verification, scoped Shopify
          permissions, hashed customer references, and idempotency controls. No
          system is completely secure, and we cannot guarantee absolute
          security.
        </p>

        <h2>Your choices</h2>
        <p>
          Customers can contact the Shopify merchant where they placed their
          order to request access, correction, or deletion. The merchant
          controls that order information, and Shopify sends the request to
          Gooper.io. If you connected an assistant, you can manage or remove
          verified emails and disconnect Gooper.io at{" "}
          <a href="/connect/manage">Manage your Gooper.io connection</a> from the
          browser that approved it. Merchants can uninstall the app at any time.
        </p>

        <h2>Contact us</h2>
        {supportEmail ? (
          <p>
            Send questions about this policy or about the data Gooper.io
            processes to <a href={`mailto:${supportEmail}`}>{supportEmail}</a>.
            If you are a customer asking about a specific order, include the
            store you bought from. We may direct you to that merchant, since
            they control the order information.
          </p>
        ) : (
          <p>
            Contact Gooper.io through the support link on its Shopify App Store
            listing with questions about this policy or about the data Gooper.io
            processes.
          </p>
        )}

        <h2>Changes</h2>
        <p>
          We may update this policy as the service or legal requirements change.
          An updated effective date will appear at the top of this page.
        </p>
      </main>
    </PublicShell>
  );
}
