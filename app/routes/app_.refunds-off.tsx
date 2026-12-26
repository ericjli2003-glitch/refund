import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { useLoaderData, useRouteError } from "react-router";
import { AppProvider } from "@shopify/shopify-app-react-router/react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { TurnRefundsOff } from "../components/TurnRefundsOff";
import { POLARIS_URL } from "../polaris";
import { authenticate } from "../shopify.server";
import {
  refundsEnabled,
  turnRefundsOff,
} from "../services/refund-controls.server";

// The trailing underscore keeps this route outside the paid /app layout.
export async function loader({ request }: LoaderFunctionArgs) {
  const { session } = await authenticate.admin(request);
  return {
    apiKey: process.env.SHOPIFY_API_KEY ?? "",
    enabled: await refundsEnabled(session.shop),
  };
}

export async function action({ request }: ActionFunctionArgs) {
  const { session } = await authenticate.admin(request);
  if (
    request.method !== "POST" ||
    (await request.formData()).get("intent") !== "turnRefundsOff"
  )
    throw new Response("Unknown action.", { status: 400 });
  await turnRefundsOff(session.shop);
  return null;
}

export default function RefundControls() {
  const { apiKey, enabled } = useLoaderData<typeof loader>();
  return (
    <AppProvider apiKey={apiKey} polarisUrl={POLARIS_URL}>
      <s-page heading="Automatic refunds">
        <s-section>
          <s-stack direction="block" gap="base">
            {enabled ? (
              <>
                <s-paragraph>
                  You can stop new automatic refunds even when your plan or
                  settings are unavailable.
                </s-paragraph>
                <TurnRefundsOff />
              </>
            ) : (
              <s-banner tone="success" heading="Automatic refunds are off">
                Customers can still get quotes. Existing returns and other
                settings are unchanged.
              </s-banner>
            )}
            <s-button href="/app?continueToPlan=1">
              Continue to dashboard or plans
            </s-button>
          </s-stack>
        </s-section>
      </s-page>
    </AppProvider>
  );
}

export function ErrorBoundary() {
  return boundary.error(useRouteError());
}
export const headers: HeadersFunction = (args) => boundary.headers(args);
