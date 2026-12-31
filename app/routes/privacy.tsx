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
        <p className={styles.updated}>Effective December 21, 2026</p>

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
        <h2>Assistant connections and email verification</h2>
        <p>
          When you connect an assistant, you can verify your checkout email
          with a code on Gooper.io or a confirmation link. We use confirmed
          addresses to look up purchases at the store you choose. We store
          confirmed addresses and the customer ID or email used for a store
          link encrypted, with keyed hashes for matching.
        </p>
        <p>
          Your connected assistant can receive store and order details,
          eligible items, quotes, fees and return status. Supported assistants
          can also send your confirmed return instructions. The assistant
          provider handles the conversation under its own privacy policy.
          Never share sign-in or verification codes in chat.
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
          When a shopper confirms an eligible return with automatic labels enabled, Gooper.io shares the
          sender and destination contact details, package measurements and any
          customs declaration with EasyPost and its carriers. Merchants authorize automatic purchases under their shipping rules. Shopify receives the label and tracking for delivery
          to the customer. We store the merchant’s encrypted connection and
          return address until disconnection or store deletion, and shipment
          references with the return. Carrier records follow the provider’s own
          retention policies.
        </p>
        <p>
          Shopify provides store, order and refund services. Render hosts
          the app and database. Resend processes the destination address and
          message content to deliver verification emails. We do not sell
          personal information or use it for cross-context behavioral advertising.
        </p>

        <h2>Retention and deletion</h2>
        <p>
          We retain records only as long as needed to operate, secure, and
          support the service or meet legal obligations. Gooper.io processes
          Shopify&apos;s mandatory customer data request, customer redaction,
          and shop redaction webhooks. A requested export stays available
          to the merchant while pending. Marking it complete clears the report
          and customer reference and retains a completion receipt to prevent
          duplicate processing.
        </p>
        <p>
          Uninstall and shop redaction remove that store&apos;s data, including
          links and addresses confirmed in chat for that store. An address
          verified independently during setup can still serve other stores.
          Customer redaction removes returns, drafts, links and addresses
          confirmed in chat for that store. For matching addresses confirmed
          elsewhere, we keep a record on the connection to prevent automatic
          relinking to that store until you verify again. Other stores keep
          their own records. Store links and assistant connections expire after
          365 days of inactivity and are removed during cleanup. We delete
          expired drafts during cleanup and use hashed delivery limits for
          one hour to prevent repeated verification emails.
        </p>
        <p>
          In the browser you used to connect, visit{" "}
          <a href="/connect/manage">Manage connections</a> to remove a
          confirmed email or disconnect. Disconnecting removes stored
          addresses and links. A revoked connection record remains for one
          day before cleanup to prevent reuse.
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
          Gooper.io. Merchants can uninstall the app at any time.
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
