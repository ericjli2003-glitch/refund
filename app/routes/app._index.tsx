import { MerchantInterview } from "../components/MerchantInterview";
import { displayPolicy, refundLimits } from "../refund-limits";
import {orderWindowLimit} from "../services/order-window.server";
import { useEffect, useState, type ReactNode } from "react";
import { useAppBridge } from "@shopify/app-bridge-react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import {
  useActionData,
  useLoaderData,
  useNavigation,
  useRouteLoaderData,
  useRouteError,
  isRouteErrorResponse,
  useSubmit,
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";

import { TurnRefundsOff } from "../components/TurnRefundsOff";
import { returnPage, describeRows } from "../services/merchant-returns.server";
import prisma from "../db.server";
import { canListShop } from "../services/directory-visibility.server";
import {
  dashboardFundedActionAvailable,
  fundedReturnProgress,
} from "../funded-return-display";
import { describeRefundProgress } from "../refund-status";
import type { loader as appLoader } from "./app";
import {
  fundedSandboxEnabled,
  listDashboardFundedReturns,
  updateDashboardFundedReturn,
} from "../services/funded-return-sandbox.server";
import {
  canArchiveReturn,
  canReceiveReturn,
  canRemoveReturn,
  canRetryReturn,
  idle,
  reopenReturn,
  canResolveReturn,
  resolveInShopify,
  receiveReturnedItems,
  removeUnsubmittedReturn,
  retryApprovedReturn,
  setReturnArchived,
  wantsRestock,
} from "../services/automatic-return.server";
import {
  provisionMerchant,
  merchantProfilePath,
} from "../services/merchant-directory.server";
import { appOrigin } from "../services/customer-security.server";
import { hasScope } from "../services/shopify-admin.server";
import {
  discoveryStatus,
  publishRefundPolicyParagraph,
  refundPolicyParagraph,
  removeRefundPolicyParagraph,
} from "../services/agent-discovery-publish.server";
import {
  FINAL_SALE_COLLECTION_LIMIT,
  RETURN_RULES_SCOPE,
  verifiedLinksAllowed,
} from "../services/verified-customer-returns.server";
import { RETURN_INSTRUCTIONS_MAX_LENGTH } from "../services/return-guidance.server";
import { policyEdits } from "../policy-edits";
import { PolicyError, savePolicyEdits, shopifyPolicyChecks } from "../services/policy-edits.server";

type Money = {
  amount: string;
  currencyCode: string;
};

type ShopLocation = { id: string; name: string };

type OrdersQueryResponse = {
  data?: {
    shop: { currencyCode: string };
    locations: { nodes: ShopLocation[] };
  };
  errors?: Array<{ message: string }>;
};

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { authenticateDashboardAdmin } = await import("../services/app-plan.server");
  const { admin, session } = await authenticateDashboardAdmin(request);
  const merchant = await provisionMerchant(session.shop, admin);
  const url = new URL(request.url);
  const showArchived = url.searchParams.get("archived") === "1";
  // Opens the policy editor from the URL, for screenshots and for linking
  // a merchant straight to the settings.
  const policyOpen = url.searchParams.get("policy_open") === "1";
  const fundedSandbox = fundedSandboxEnabled();
  const gooperPreview =
    fundedSandbox && !showArchived && url.searchParams.get("gooper_preview") === "1";

  const response = await admin.graphql(
    `#graphql
      query RefundDashboardData {
        shop { currencyCode }
        locations(first: 50, includeInactive: false) {
          nodes { id name }
        }
      }`,
  );

  const responseJson = (await response.json()) as OrdersQueryResponse;
  if (!responseJson.data || responseJson.errors?.length) {
    const message =
      responseJson.errors?.map((error) => error.message).join(", ") ||
      "Shopify did not return order data.";
    throw new Response(message, { status: 502 });
  }

  // Final-sale collections for store links that skip signing in again.
  const canReadProducts = hasScope(session.scope, RETURN_RULES_SCOPE);
  let collections: Array<{ id: string; title: string }> = [];
  if (canReadProducts) {
    const collectionResponse = await admin.graphql(`#graphql
      query FinalSaleCollectionChoices {
        collections(first: 100, sortKey: TITLE) { nodes { id title } }
      }`);
    const collectionJson = (await collectionResponse.json()) as {
      data?: { collections: { nodes: Array<{ id: string; title: string }> } };
    };
    collections = collectionJson.data?.collections?.nodes ?? [];
  }

  const [storedPolicy, results, privacyRequests, discovery] =
    await Promise.all([
      prisma.storePolicy.findUnique({ where: { shop: session.shop } }),
      returnPage(session.shop,showArchived,url),
      prisma.privacyRequest.findMany({
        where: { shop: session.shop, status: "PENDING" },
        // Only the logged, authenticated export may return the report itself.
        select: { id: true, createdAt: true },
        orderBy: { createdAt: "asc" },
        take: 10,
      }),
      discoveryStatus(admin),
    ]);
  const gooperReturns =
    fundedSandbox && !showArchived
      ? await listDashboardFundedReturns(session.shop)
      : [];

  return {
    fundedSandbox,
    gooperPreview,
    // "1" is the dashboard without its aside column; "policy" is the return
    // policy editor on its own. Both exist for App Store listing screenshots.
    appStoreShot: ["1", "policy"].includes(
      url.searchParams.get("app_store_shot") ?? "",
    ),
    policyShot: url.searchParams.get("app_store_shot") === "policy",
    linksActive: verifiedLinksAllowed(storedPolicy,session.scope),
    maxDays:orderWindowLimit(session.scope),
    locations: responseJson.data.locations.nodes,
    collections,
    canReadProducts,
    finalSaleCollectionLimit: FINAL_SALE_COLLECTION_LIMIT,
    saved: url.searchParams.get("saved") === "true",
    retried: url.searchParams.get("retried") === "true",
    received: url.searchParams.get("received") === "true",
    removed: url.searchParams.get("removed") === "true",
    gooperReceived: fundedSandbox && url.searchParams.get("gooperReceived") === "true",
    gooperCompleted: fundedSandbox && url.searchParams.get("gooperCompleted") === "true",
    archivedOne: url.searchParams.get("archived_one") === "true",
    restored: url.searchParams.get("restored") === "true",
    listingSaved: url.searchParams.get("listingSaved") === "true",
    interviewShop: session.shop,
    returnPortalUrl: `${appOrigin()}/returns/${session.shop}`,
    listingAvailable: canListShop(session.shop),
    listed: merchant.discoveryPublished && canListShop(session.shop),
    merchantProfileUrl: merchant.discoveryPublished && canListShop(session.shop)
      ? appOrigin() + merchantProfilePath(session.shop)
      : null,
    privacyResolved: url.searchParams.get("privacyResolved") === "true",
    siteToolsActivationUrl: new URL(
      `/admin/themes/current/editor?context=apps&template=index&activateAppId=${encodeURIComponent(
        process.env.SHOPIFY_API_KEY ?? "",
      )}/refund-site-tools`,
      `https://${session.shop}`,
    ).toString(),
    policy: storedPolicy
      ? displayPolicy(storedPolicy, responseJson.data.shop.currencyCode)
      : {
      updatedAt: undefined, currencyChanged: false,
      automaticRefundsEnabled: false,
      returnWindowDays: 30,
      maxAutoRefundAmount: refundLimits(responseJson.data.shop.currencyCode).initial,
      currencyCode: responseJson.data.shop.currencyCode,
      returnLocationId: null as string | null,
      returnInstructions: null as string | null,
      returnPolicyUrl: null as string | null,
      refundTiming: "IMMEDIATE",
      verifiedStoreLinks: true,
      restockingFeePercent: "0",
      returnShippingFee: "0.00",
      finalSaleCollectionIds: [] as string[],
      returnRulesConfirmedAt: null as Date | null,
      returnRulesMismatch: null as string | null,
    },
    instructionsMaxLength: RETURN_INSTRUCTIONS_MAX_LENGTH,
    discovery,
    discoverySaved: url.searchParams.get("discovery"),
    refundPolicyPreview: refundPolicyParagraph(session.shop)
      .replace(/<[^>]+>/g, "")
      .replace(/&amp;/g, "&"),
    showArchived,
    policyOpen,
    archivedCount: await prisma.agentReturn.count({
      where: { shop: session.shop, archivedAt: { not: null } },
    }),
    paging: results.paging,
    agentReturns: (await describeRows(admin,results.rows)).map((agentReturn) => ({
      ...agentReturn,
      archivable: canArchiveReturn(agentReturn),
      retryable: canRetryReturn(agentReturn),
      stuck: idle(agentReturn),
      // Once refunded, the only problems recorded here are about the items.
      stockUnsure: agentReturn.status.startsWith("REFUND_") && !!agentReturn.failureReason,
      resolvable: canResolveReturn(agentReturn),
      receivable: canReceiveReturn(agentReturn),
      removable: canRemoveReturn(agentReturn),
    })),
    gooperReturns,
    gooperActionId: gooperReturns.length ? crypto.randomUUID() : null,
    privacyRequests,
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { authenticatePlanAdmin } = await import("../services/app-plan.server");
  const { admin, session, redirect } = await authenticatePlanAdmin(request);
  const formData = await request.formData();
  const back = (flag?: string) => {
    const at = new URL(request.url).searchParams,
      to = new URLSearchParams();
    for (const key of ["q", "page", "after", "archived"])
      if (at.get(key)) to.set(key, at.get(key)!);
    if (flag) to.set(flag, "true");
    return redirect(to.size ? `/app?${to}` : "/app");
  };
  if (
    formData.get("intent") === "fundedReceive" ||
    formData.get("intent") === "fundedComplete"
  ) {
    if (!fundedSandboxEnabled())
      throw new Response("Not found", { status: 404 });
    const completesReturn = formData.get("intent") === "fundedComplete";
    try {
      await updateDashboardFundedReturn(session.shop, {
        id: String(formData.get("fundedReturnId") ?? ""),
        version: Number(formData.get("version")),
        actionId: String(formData.get("actionId") ?? ""),
        action: completesReturn ? "INSPECT_ITEM" : "RECEIVE_ITEM",
      });
    } catch (error) {
      return {
        heading: "The Gooper return wasn't updated",
        error:
          error instanceof Error ? error.message : "The action did not finish.",
      };
    }
    return redirect(
      completesReturn
        ? "/app?gooperCompleted=true"
        : "/app?gooperReceived=true",
    );
  }
  if (formData.get("intent") === "resolvePrivacyRequest") {
    const requestId = formData.get("requestId");
    if (typeof requestId !== "string" || !requestId) {
      throw new Response("Privacy request ID is required.", { status: 400 });
    }
    await prisma.privacyRequest.updateMany({
      where: { id: requestId, shop: session.shop, status: "PENDING" },
      // Keep the webhook receipt so a replay cannot recreate the export.
      data: {
        status: "COMPLETED",
        completedAt: new Date(),
        customerSubjectHash: null,
        reportData: {},
      },
    });
    return redirect("/app?privacyResolved=true");
  }

  if (
    formData.get("intent") === "archiveReturn" ||
    formData.get("intent") === "unarchiveReturn"
  ) {
    const agentReturnId = formData.get("agentReturnId");
    if (typeof agentReturnId !== "string" || !agentReturnId)
      throw new Response("Return ID is required.", { status: 400 });
    const archived = formData.get("intent") === "archiveReturn";
    try {
      await setReturnArchived(session.shop, agentReturnId, archived);
    } catch (error) {
      return {
        heading: archived
          ? "The return wasn't archived"
          : "The return wasn't restored",
        error: error instanceof Error ? error.message : "Please try again.",
      };
    }
    return back(archived ? "archived_one" : "restored");
  }

  if (
    formData.get("intent") === "retryReturn" ||
    formData.get("intent") === "receiveReturn"
  ) {
    const retry = formData.get("intent") === "retryReturn";
    const agentReturnId = formData.get("agentReturnId");
    if (typeof agentReturnId !== "string" || !agentReturnId) {
      throw new Response("Return ID is required.", { status: 400 });
    }
    try {
      if (retry) await retryApprovedReturn(session.shop, agentReturnId);
      else
        await receiveReturnedItems(
          session.shop,
          agentReturnId,
          undefined,
          wantsRestock(formData.get("restock")),
        );
    } catch (error) {
      return {
        heading: retry
          ? "Retry stopped"
          : "The return wasn't marked received",
        error:
          error instanceof Error ? error.message : "The action did not finish.",
      };
    }
    return back(retry ? "retried" : "received");
  }

  if (formData.get("intent") === "reopenReturn") {
    const id = formData.get("agentReturnId");
    if (typeof id !== "string" || !id) return { heading: "Select a return", error: "Reload and try again." };
    try {
      await reopenReturn(session.shop, id);
      // Undo moves the return out of the archive, so show where it went.
      return redirect("/app");
    } catch {
      return { heading: "Return not reopened", error: "Check the current status and try again." };
    }
  }

  if (formData.get("intent") === "resolveReturn") {
    const id = formData.get("agentReturnId");
    if (typeof id !== "string" || !id || formData.get("verified") !== "yes")
      throw new Response("Confirm you checked this return in Shopify.", { status: 400 });
    try {
      await resolveInShopify(session.shop, id);
      return back();
    } catch (error) {
      return { heading: "Return not resolved", error: error instanceof Error ? error.message : "Check the order." };
    }
  }

  if (formData.get("intent") === "removeReturn") {
    const agentReturnId = formData.get("agentReturnId");
    if (typeof agentReturnId !== "string" || !agentReturnId) {
      throw new Response("Return ID is required.", { status: 400 });
    }
    try {
      await removeUnsubmittedReturn(session.shop, agentReturnId);
    } catch (error) {
      return {
        heading: "The request wasn't removed",
        error:
          error instanceof Error ? error.message : "The action did not finish.",
      };
    }
    return back("removed");
  }

  // Stale tabs may still submit these retired actions. Never fall through to
  // return-policy saving or call Shopify's theme APIs, even on old installations.
  const discoveryIntent = formData.get("intent");
  if (discoveryIntent === "publishAgents" || discoveryIntent === "removeAgents") {
    throw new Response("Theme publishing is no longer supported. Use the Gooper.io app embed or the return guide.", {
      status: 400,
    });
  }
  if (discoveryIntent === "publishPolicy" || discoveryIntent === "removePolicy") {
    try {
      if (discoveryIntent === "publishPolicy")
        await publishRefundPolicyParagraph(admin, session.shop);
      else await removeRefundPolicyParagraph(admin);
    } catch (error) {
      return {
        heading: "Your refund policy wasn't changed",
        error:
          error instanceof Error ? error.message : "The action did not finish.",
      };
    }
    return redirect(`/app?discovery=${discoveryIntent}`);
  }

  if (formData.get("intent") === "setListing") {
    if (!canListShop(session.shop))
      throw new Response("This store is private.", { status: 403 });
    // Listing affects only the public store directory, never an existing return.
    await prisma.merchantDirectory.updateMany({
      where: { shop: session.shop },
      data: { discoveryPublished: formData.get("listed") === "true" },
    });
    return redirect("/app?listingSaved=true");
  }

  if (formData.get("intent") !== "patchPolicy")
    throw new Response("Reload the dashboard before saving your policy.", { status: 400 });
  try {
    const changed = await savePolicyEdits(
      session.shop, formData, shopifyPolicyChecks(session.shop, admin, session.scope),
    );
    if (!changed) return redirect("/app");
  } catch (error) {
    if (error instanceof PolicyError)
      return { heading: "Policy not saved", error: error.message, field:error.field };
    throw error;
  }
  return redirect("/app?saved=true");
};

function formatMoney(money: Money) {
  return new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: money.currencyCode,
  }).format(Number(money.amount));
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
  }).format(new Date(value));
}

const FINANCING_PREVIEW_STAGES = [
  {
    label: "Refund paid by Gooper",
    icon: "payout-dollar",
    actionLabel: "Mark item received",
  },
  {
    label: "Ready to complete",
    icon: "package-fulfilled",
    actionLabel: "Complete Gooper return",
  },
  {
    label: "Gooper return complete",
    icon: "receipt-paid",
    actionLabel: null,
  },
] as const;

// Polaris has no disclosure component, so the browser's own <details> keeps an
// explanation one click away rather than filling the page with it. Native means
// it opens without JavaScript and reads correctly to a screen reader.
function Explainer({
  summary,
  children,
}: {
  summary: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="gooper-explainer"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary style={{ cursor: "pointer" }}>
        <s-stack direction="inline" gap="small-200" alignItems="center">
          {/* The browser's own marker is hidden in favour of Polaris's
              chevron, so the disclosure matches the rest of the admin. */}
          <s-icon
            type={open ? "chevron-down" : "chevron-right"}
            tone="neutral"
          />
          <s-text color="subdued">{summary}</s-text>
        </s-stack>
      </summary>
      <s-box paddingBlockStart="small-200">
        <s-stack direction="block" gap="small-200">
          {children}
        </s-stack>
      </s-box>
    </details>
  );
}

function ReturnAutomationOverview({
  automaticRefundsEnabled,
  refundTiming,
  verifiedStoreLinks,
  returnWindowDays,
}: {
  automaticRefundsEnabled: boolean;
  refundTiming: string;
  verifiedStoreLinks: boolean;
  returnWindowDays: string;
}) {
  return (
    <>
      <s-paragraph color="subdued">
        Review how Gooper.io handles eligible returns. Expand the editor only
        when you need to change the policy.
      </s-paragraph>
      <s-grid
        gridTemplateColumns="repeat(auto-fit, minmax(160px, 1fr))"
        gap="base"
      >
        <s-stack direction="block" gap="small-200">
          <s-text type="strong">Automatic refunds</s-text>
          <s-badge tone={automaticRefundsEnabled ? "success" : "warning"}>
            {automaticRefundsEnabled ? "Enabled" : "Quotes only"}
          </s-badge>
        </s-stack>
        <s-stack direction="block" gap="small-200">
          <s-text type="strong">Refund timing</s-text>
          <s-text color="subdued">
            {refundTiming === "ON_RECEIPT"
              ? "After the item is received"
              : "When the customer confirms"}
          </s-text>
        </s-stack>
        <s-stack direction="block" gap="small-200">
          <s-text type="strong">AI-assisted returns</s-text>
          <s-badge tone={verifiedStoreLinks ? "success" : "warning"}>
            {verifiedStoreLinks ? "Enabled" : "Paused"}
          </s-badge>
        </s-stack>
        <s-stack direction="block" gap="small-200">
          <s-text type="strong">Return window</s-text>
          <s-text color="subdued">{returnWindowDays} days</s-text>
        </s-stack>
      </s-grid>
    </>
  );
}

export default function RefundDashboard() {
  const { policy } = useLoaderData<typeof loader>();
  return (
    <Dashboard key={policy.updatedAt?.toISOString() + policy.currencyCode} />
  );
}

function Dashboard() {
  const {
    fundedSandbox,
    gooperPreview,
    appStoreShot,
    policyShot,
    linksActive,
    maxDays,
    locations,
    collections,
    canReadProducts,
    finalSaleCollectionLimit,
    saved,
    retried,
    received,
    removed,
    gooperReceived,
    gooperCompleted,
    archivedOne,
    restored,
    showArchived,
    policyOpen,
    paging,
    archivedCount,
    listingAvailable,
    listed,
    listingSaved,
    privacyResolved,
    policy,
    siteToolsActivationUrl,
    interviewShop,
    returnPortalUrl,
    merchantProfileUrl,
    instructionsMaxLength,
    discovery,
    discoverySaved,
    refundPolicyPreview,
    agentReturns,
    gooperReturns,
    gooperActionId,
    privacyRequests,
  } = useLoaderData<typeof loader>();
  const appData = useRouteLoaderData<typeof appLoader>("routes/app");
  const actionData = useActionData<typeof action>();
  const fieldError=(field:string)=>actionData && "field" in actionData && actionData.field===field ? actionData.error : undefined;
  const submit = useSubmit();
  const busy = useNavigation().state !== "idle";
  const bridge = useAppBridge();
  const [storefrontActive, setStorefrontActive] = useState<boolean | null>(
    null,
  );
  useEffect(() => {
    let disposed = false;
    const check = async () => {
      try {
        const extensions = await bridge.app.extensions();
        const active = extensions.some(
          (extension) =>
            extension.type === "theme_app_extension" &&
            extension.activations.some(
              (block) =>
                "handle" in block &&
                "status" in block &&
                block.handle === "refund-site-tools" &&
                block.status === "active",
            ),
        );
        if (!disposed) setStorefrontActive(active);
      } catch {
        /* Hosted portal access does not depend on the theme check. */
      }
    };
    void check();
    window.addEventListener("focus", check);
    return () => {
      disposed = true;
      window.removeEventListener("focus", check);
    };
  }, [bridge]);
  const [imported, setImported] = useState(false);
  const [confirmRules, setConfirmRules] = useState(false);
  const [automaticRefundsEnabled, setAutomaticRefundsEnabled] = useState(
    policy.automaticRefundsEnabled,
  );
  const [returnWindowDays, setReturnWindowDays] = useState(
    String(policy.returnWindowDays),
  );
  const [maxAutoRefundAmount, setMaxAutoRefundAmount] = useState(
    policy.maxAutoRefundAmount,
  );
  const [returnLocationId, setReturnLocationId] = useState(
    policy.returnLocationId ?? "",
  );
  const [refundTiming, setRefundTiming] = useState(policy.refundTiming);
  const [verifiedStoreLinks, setVerifiedStoreLinks] = useState(
    policy.verifiedStoreLinks,
  );
  const [restockingFeePercent, setRestockingFeePercent] = useState(
    policy.restockingFeePercent,
  );
  const [returnShippingFee, setReturnShippingFee] = useState(
    policy.returnShippingFee,
  );
  const [finalSaleCollectionIds, setFinalSaleCollectionIds] = useState<
    string[]
  >(policy.finalSaleCollectionIds);
  const [returnInstructions, setReturnInstructions] = useState(
    policy.returnInstructions ?? "",
  );
  const [returnPolicyUrl, setReturnPolicyUrl] = useState(
    policy.returnPolicyUrl ?? "",
  );
  const [previewStageByReturn, setPreviewStageByReturn] = useState<
    Record<string, number>
  >({});

  const [discoveryMessage, setDiscoveryMessage] = useState("");

  // Asks Shopify for the optional permission first when it isn't granted yet,
  // then saves. Declining leaves everything as it was.
  async function discoveryAction(
    intent: "publishPolicy" | "removePolicy",
    scope: string,
    granted: boolean,
  ) {
    setDiscoveryMessage("");
    if (!granted) {
      try {
        const response = await bridge.scopes.request([scope]);
        if (response.result !== "granted-all") {
          setDiscoveryMessage("Nothing changed: the permission wasn't granted.");
          return;
        }
      } catch {
        setDiscoveryMessage(
          "Shopify couldn't ask for the permission. Reload the page and try again.",
        );
        return;
      }
    }
    submit({ intent }, { method: "post" });
  }

  const returnAction = (
    intent:
      | "retryReturn"
      | "resolveReturn"
      | "reopenReturn"
      | "receiveReturn"
      | "removeReturn"
      | "archiveReturn"
      | "unarchiveReturn",
    agentReturnId: string,
    // Null where the button's own label is the whole explanation, which keeps
    // a row that needs nothing from the merchant down to one line.
    explanation: string | null,
    label: string,
    fields: Record<string, string> = {},
  ) => (
    <form
      method="post"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy) return;
        if (intent === "resolveReturn" && !window.confirm(
          "Have you verified the return, payments and inventory in Shopify? This closes the request without moving money or stock and allows new requests for these items."
        )) return;
        submit(event.currentTarget);
      }}
    >
      <input type="hidden" name="intent" value={intent} />
      <input type="hidden" name="agentReturnId" value={agentReturnId} />
      {Object.entries(fields).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <s-stack direction="block" gap="small-200">
        {explanation && (
          <s-paragraph color="subdued">{explanation}</s-paragraph>
        )}
        <s-box>
          <s-button type="submit" variant="secondary" disabled={busy || undefined}>
            {label}
          </s-button>
        </s-box>
      </s-stack>
    </form>
  );

  const fundedReturnAction = (
    intent: "fundedReceive" | "fundedComplete",
    fundedReturnId: string,
    version: number,
    label: string,
    explanation?: string,
  ) => (
    <form
      method="post"
      onSubmit={(event) => {
        event.preventDefault();
        submit(event.currentTarget);
      }}
    >
      <input type="hidden" name="intent" value={intent} />
      <input type="hidden" name="fundedReturnId" value={fundedReturnId} />
      <input type="hidden" name="version" value={version} />
      <input type="hidden" name="actionId" value={gooperActionId ?? ""} />
      <s-stack direction="block" gap="small-200">
        {explanation && (
          <s-paragraph color="subdued">{explanation}</s-paragraph>
        )}
        <s-box>
          <s-button type="submit" variant="secondary">
            {label}
          </s-button>
        </s-box>
      </s-stack>
    </form>
  );

  // Always "base". Polaris renders nothing at all at inlineSize="large" — not
  // the aside column, and not the main column either — so the screenshot modes
  // drop sections instead of widening the page.
  return (
    <s-page heading="Gooper.io" inlineSize="base">
      <style>{`
        .gooper-explainer > summary { list-style: none; }
        .gooper-explainer > summary::-webkit-details-marker { display: none; }
        .gooper-policy-editor > summary { cursor: pointer; }
      `}</style>
      {!appStoreShot && (
        <s-button slot="primary-action" href="shopify:admin/orders">
          View all orders
        </s-button>
      )}

      {/* The screenshot layouts hide the rest of the aside, so the installed
          status moves into the main column there rather than sitting alone in
          an otherwise empty column. The policy screenshot shows the editor on
          its own, so it drops this section entirely. */}
      {!policyShot && (
        <s-section
          slot={appStoreShot ? undefined : "aside"}
          heading="Gooper.io is installed"
        >
          <s-stack direction="block" gap="base">
            <s-paragraph>
              Your store is connected. Customers can verify purchases and get
              return estimates through your hosted return portal. No separate
              Gooper.io account or connector is needed.
            </s-paragraph>
            <s-stack direction="inline" gap="base">
              <s-button
                href={returnPortalUrl}
                target="_blank"
                variant="primary"
              >
                Open your return portal
              </s-button>
              {!appStoreShot && <s-button href="/app/postage">Return labels</s-button>}
              {fundedSandbox && (
                <s-button href="/app/funded-returns">
                  Funded returns sandbox
                </s-button>
              )}
              {fundedSandbox && !appStoreShot && !showArchived && !gooperPreview && (
                <s-button href="/app?gooper_preview=1" icon="view">
                  Preview funded returns
                </s-button>
              )}
              {merchantProfileUrl && (
                <s-button href={merchantProfileUrl} target="_blank">
                  View your public return page
                </s-button>
              )}
            </s-stack>
          </s-stack>
        </s-section>
      )}

      {appData && !appStoreShot && (
        <s-section slot="aside" heading="Your plan">
          <s-stack direction="block" gap="base">
            <s-paragraph>
              You&apos;re on the {appData.plan.name} plan
              {appData.plan.test || appData.plan.freeDevelopmentTest
                ? " (test charge, not billed)."
                : ". Shopify bills it with your other app charges."}
            </s-paragraph>
            <s-box>
              <s-button
                href={appData.planSelectionUrl}
                target="_top"
                variant="secondary"
              >
                Change plan
              </s-button>
            </s-box>
          </s-stack>
        </s-section>
      )}

      {saved && policy.verifiedStoreLinks && !policy.returnRulesConfirmedAt && (
        <s-banner heading="Saved, but AI-assisted returns are still paused" tone="warning">
          Open &quot;Edit automation and return policy&quot;, review your fees and
          final-sale collections, tick the confirmation box and save.
        </s-banner>
      )}

      {saved && !(policy.verifiedStoreLinks && !policy.returnRulesConfirmedAt) && (
        <s-banner heading="Automatic return policy saved" tone="success">
          The policy applies to the next return a customer confirms.
        </s-banner>
      )}

      {retried && (
        <s-banner heading="Retry finished" tone="info">
          Check the return&apos;s status under Recent returns.
        </s-banner>
      )}

      {received && (
        <s-banner heading="Return marked received" tone="success">
          Check the return&apos;s status under Recent returns.
        </s-banner>
      )}

      {gooperReceived && (
        <s-banner heading="Gooper return marked received" tone="success">
          Review the item, then complete the Gooper return when it is accepted.
        </s-banner>
      )}

      {gooperCompleted && (
        <s-banner heading="Gooper return ready for repayment" tone="success">
          The accepted amount is ready for repayment to Gooper.
        </s-banner>
      )}

      {gooperPreview && !appStoreShot && (
        <s-banner heading="Funded returns preview" tone="info" dismissible>
          This demonstrates the proposed funded-return workflow. No customer
          payout, merchant repayment, Shopify refund, or inventory change is
          made from these preview controls.
        </s-banner>
      )}

      {archivedOne && (
        <s-banner heading="Return archived" tone="success" dismissible>
          It is off this list. Shopify still has the return, and a customer data
          request still reports it.
        </s-banner>
      )}
      {restored && (
        <s-banner heading="Return restored" tone="success">
          It is back on the main list.
        </s-banner>
      )}
      {removed && (
        <s-banner heading="Return request removed" tone="success">
          The customer can try that return again.
        </s-banner>
      )}

      {(discoverySaved === "publishPolicy" || discoverySaved === "removePolicy") && (
        <s-banner heading="AI assistant setup saved" tone="success">
          {discoverySaved === "publishPolicy"
            ? "Your refund policy now tells customers and AI assistants that returns go through Gooper.io."
            : "Gooper.io's paragraph was removed from your refund policy."}
        </s-banner>
      )}

      {listingSaved && (
        <s-banner heading="Directory listing saved" tone="success">
          {listed
            ? "Your store is listed in Gooper.io's store directory."
            : "Your store is hidden from Gooper.io's store directory."}
        </s-banner>
      )}

      {privacyRequests.length > 0 && (
        <s-section heading="Pending privacy requests">
          <s-stack direction="block" gap="base">
            <s-banner heading="Customer data export required" tone="warning">
              Download each verified customer export, deliver it through your
              compliance process, then mark the request completed. Completion
              permanently clears the report and closes its download link.
            </s-banner>
            {privacyRequests.map((privacyRequest) => (
              <s-stack
                key={privacyRequest.id}
                direction="inline"
                gap="base"
                alignItems="center"
              >
                <s-link href={`/app/privacy/${privacyRequest.id}`}>
                  Download request from{" "}
                  {formatDate(privacyRequest.createdAt.toString())}
                </s-link>
                <form
                  method="post"
                  onSubmit={(event) => {
                    event.preventDefault();
                    submit(event.currentTarget);
                  }}
                >
                  <input
                    type="hidden"
                    name="intent"
                    value="resolvePrivacyRequest"
                  />
                  <input
                    type="hidden"
                    name="requestId"
                    value={privacyRequest.id}
                  />
                  <s-button type="submit" variant="secondary">
                    Mark completed
                  </s-button>
                </form>
              </s-stack>
            ))}
          </s-stack>
        </s-section>
      )}
      {!policyShot && (
        <s-section
          heading={showArchived ? "Archived returns" : "Recent returns"}
          padding="none"
        >
          <s-box padding="base">
            <form
              method="get"
              action="/app"
              onSubmit={(event) => {
                event.preventDefault();
                submit(event.currentTarget);
              }}
              onKeyDownCapture={(event) => {
                // The custom search field does not submit on Enter.
                if (event.key !== "Enter" || event.nativeEvent.isComposing ||
                    (event.target as HTMLElement).localName !== "s-text-field") return;
                event.preventDefault();
                event.currentTarget.requestSubmit();
              }}
            >
              <s-stack direction="inline" gap="base" alignItems="center">
                {showArchived && <input type="hidden" name="archived" value="1"/>}
                <s-text-field
                  key={paging.q}
                  name="q"
                  label="Order, return, refund or status"
                  defaultValue={paging.q}
                />
                <s-button type="submit">Search</s-button>
                {paging.previous && <s-link href={paging.previous}>Previous</s-link>}
                <s-text>Page {paging.page}</s-text>
                {paging.next && <s-link href={paging.next}>Next</s-link>}
              </s-stack>
            </form>
            {showArchived ? (
              <s-link href="/app">Back to recent returns</s-link>
            ) : (
              archivedCount > 0 && (
                <s-link href="/app?archived=1">
                  View {archivedCount} archived return
                  {archivedCount === 1 ? "" : "s"}
                </s-link>
              )
            )}
          </s-box>
          {agentReturns.length === 0 && gooperReturns.length === 0 ? (
            <s-box padding="large">
              <s-paragraph color="subdued">
                {paging.previous
                  ? "Nothing left on this page. Use Previous to go back."
                  : paging.q ? "No returns matched your search." : showArchived
                  ? "Nothing archived yet."
                  : "No customer-agent return requests have been received yet."}
              </s-paragraph>
            </s-box>
          ) : (
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Order</s-table-header>
                <s-table-header listSlot="secondary">Requested</s-table-header>
                <s-table-header listSlot="labeled">Status</s-table-header>
                <s-table-header listSlot="labeled" format="currency">
                  Refund
                </s-table-header>
              </s-table-header-row>
              <s-table-body>
                {gooperReturns.map((gooperReturn) => {
                  const progress = fundedReturnProgress(gooperReturn.state);
                  const amount = formatMoney({
                    amount: (gooperReturn.state.amountMinor / 100).toFixed(2),
                    currencyCode: gooperReturn.state.currency,
                  });
                  return (
                    <s-table-row key={`funded-${gooperReturn.id}`}>
                      <s-table-cell>
                        <s-stack direction="block" gap="small-200">
                          <s-text>{gooperReturn.state.order?.orderName}</s-text>
                          <s-text color="subdued">
                            {gooperReturn.state.order?.title}
                          </s-text>
                        </s-stack>
                      </s-table-cell>
                      <s-table-cell>
                        {formatDate(gooperReturn.createdAt.toString())}
                      </s-table-cell>
                      <s-table-cell>
                        <s-stack direction="block" gap="small-200">
                          <s-badge tone={progress.tone}>
                            {progress.label}
                          </s-badge>
                          {dashboardFundedActionAvailable(
                            gooperReturn.state,
                            "RECEIVE_ITEM",
                          ) &&
                            fundedReturnAction(
                              "fundedReceive",
                              gooperReturn.id,
                              gooperReturn.version,
                              "Mark item received",
                            )}
                          {dashboardFundedActionAvailable(
                            gooperReturn.state,
                            "INSPECT_ITEM",
                          ) &&
                            fundedReturnAction(
                              "fundedComplete",
                              gooperReturn.id,
                              gooperReturn.version,
                              "Complete Gooper return",
                              `Confirms the item was accepted and approves the ${amount} repayment to Gooper.`,
                            )}
                        </s-stack>
                      </s-table-cell>
                      <s-table-cell>{amount}</s-table-cell>
                    </s-table-row>
                  );
                })}
                {agentReturns.map((agentReturn, index) => {
                  const previewStageIndex =
                    gooperPreview && index < FINANCING_PREVIEW_STAGES.length
                      ? (previewStageByReturn[agentReturn.id] ?? index)
                      : null;
                  const preview =
                    previewStageIndex === null
                      ? null
                      : FINANCING_PREVIEW_STAGES[previewStageIndex];
                  return (
                    <s-table-row key={agentReturn.id}>
                      <s-table-cell>
                        <s-stack direction="block" gap="small-200">
                          <s-text type="strong">{agentReturn.orderName ?? agentReturn.orderId}</s-text>
                          {agentReturn.products.map((product,i)=><s-text key={i}>{product}</s-text>)}
                        </s-stack>
                      </s-table-cell>
                      <s-table-cell>
                        {formatDate(agentReturn.createdAt.toString())}
                      </s-table-cell>
                      <s-table-cell>
                        <s-stack direction="block" gap="small-200">
                          <s-stack
                            direction="inline"
                            gap="small-200"
                            alignItems="center"
                          >
                            {preview ? (
                              <s-badge tone="success" icon={preview.icon}>
                                {preview.label}
                              </s-badge>
                            ) : (
                              <s-badge
                                tone={
                                  agentReturn.stockUnsure ? "warning" : agentReturn.status !== "NEEDS_ATTENTION" &&
                                  agentReturn.refundStatus === "SUCCESS"
                                    ? "success"
                                    : agentReturn.stuck || agentReturn.status === "NEEDS_ATTENTION"
                                      ? "critical"
                                      : agentReturn.status === "NOT_SUBMITTED"
                                        ? "warning"
                                        : "info"
                                }
                              >
                                {agentReturn.stockUnsure ? "Check the returned items" : describeRefundProgress(agentReturn.stuck ? { status: "NEEDS_ATTENTION" } : agentReturn).title}
                              </s-badge>
                            )}
                            {!preview &&
                              agentReturn.returnId &&
                              agentReturn.status !== "RESOLVED" &&
                              !agentReturn.itemReceivedAt && (
                                <s-link
                                  href={`shopify:admin/orders/${agentReturn.orderId.split("/").pop()}`}
                                >
                                  Add a return label or tracking
                                </s-link>
                              )}
                          </s-stack>
                          {!preview && !showArchived && agentReturn.returnId && !agentReturn.itemReceivedAt &&
                            ["RETURN_OPEN", "AWAITING_ITEM", "REFUND_SUBMITTED", "REFUND_RECORDED"].includes(agentReturn.status) && (
                            <s-button href={`/app/postage?return=${encodeURIComponent(agentReturn.id)}`}>Prepare return label</s-button>
                          )}
                          {preview ? (
                            preview.actionLabel && (
                              <s-box>
                                <s-button
                                  type="button"
                                  variant="secondary"
                                  onClick={() =>
                                    setPreviewStageByReturn((current) => ({
                                      ...current,
                                      [agentReturn.id]: Math.min(
                                        (previewStageIndex ?? 0) + 1,
                                        FINANCING_PREVIEW_STAGES.length - 1,
                                      ),
                                    }))
                                  }
                                >
                                  {preview.actionLabel}
                                </s-button>
                              </s-box>
                            )
                          ) : (
                            <>
                              {showArchived
                                ? returnAction(
                                    "unarchiveReturn",
                                    agentReturn.id,
                                    null,
                                    "Restore",
                                  )
                                : agentReturn.archivable &&
                                  returnAction(
                                    "archiveReturn",
                                    agentReturn.id,
                                    null,
                                    "Archive",
                                  )}
                              {/* On their own line: two buttons beside the badge and
                            link wrapped badly at this column width. */}
                              {agentReturn.receivable &&
                                agentReturn.refundTiming !== "ON_RECEIPT" && (
                                  <s-stack direction="inline" gap="small-200">
                                    {returnAction(
                                      "receiveReturn",
                                      agentReturn.id,
                                      null,
                                      "Mark received",
                                      { restock: "false" },
                                    )}
                                    {returnAction(
                                      "receiveReturn",
                                      agentReturn.id,
                                      null,
                                      "Mark received and restock",
                                    )}
                                  </s-stack>
                                )}
                              {agentReturn.itemReceivedAt && (
                                <s-paragraph color="subdued">
                                  Item received{" "}
                                  {formatDate(
                                    agentReturn.itemReceivedAt.toString(),
                                  )}
                                </s-paragraph>
                              )}
                              {maxDays===59 && agentReturn.receiveBy && (
                                <s-paragraph>
                                  Mark received before {formatDate(agentReturn.receiveBy)}. After that, Shopify hides this order from Gooper.io and you must refund it in Shopify.
                                </s-paragraph>
                              )}
                              {agentReturn.failureReason && (
                                <s-paragraph>
                                  {agentReturn.failureReason}
                                </s-paragraph>
                              )}
                              {agentReturn.removable &&
                                returnAction(
                                  "removeReturn",
                                  agentReturn.id,
                                  agentReturn.returnStatus==="DECLINED" ? "Remove the declined request from Gooper.io. The Shopify record stays in place." : agentReturn.status === "NOT_SUBMITTED"
                                    ? "Shopify turned this request down, so no return or refund exists. Removing it clears it from this list."
                                    : "Shopify never confirmed a return for this request. Check the order in Shopify first; removing it only clears it from Gooper.io so the customer can try again.",
                                  "Remove",
                                )}
                              {agentReturn.retryable &&
                                returnAction(
                                  "retryReturn",
                                  agentReturn.id,
                                  "Retry can issue a real refund. Check payments in Shopify first. If a refund might already be processing, wait and check again. Gooper checks the return and existing refunds before paying. Returns due on receipt wait for the item.",
                                  "Retry refund",
                                )}
                              {agentReturn.receivable &&
                                agentReturn.refundTiming === "ON_RECEIPT" && (
                                  <s-stack gap="small-200">
                                    {returnAction(
                                      "receiveReturn", agentReturn.id, null,
                                      "Mark received and refund without restocking", { restock: "false" },
                                    )}
                                    {returnAction(
                                      "receiveReturn", agentReturn.id, null,
                                      "Mark received, refund and restock",
                                    )}
                                  </s-stack>
                                )}
                              {agentReturn.status === "RESOLVED" && returnAction(
                                "reopenReturn", agentReturn.id,
                                "Reopen this record without changing payments or stock.",
                                "Undo resolution",
                              )}
                              {agentReturn.resolvable && returnAction(
                                "resolveReturn", agentReturn.id,
                                "Use only after reconciling the return, payments and inventory in Shopify.",
                                "Resolved in Shopify", { verified: "yes" },
                              )}
                            </>
                          )}
                        </s-stack>
                      </s-table-cell>
                      <s-table-cell>
                        {agentReturn.amount && agentReturn.currencyCode
                          ? formatMoney({
                              amount: agentReturn.amount,
                              currencyCode: agentReturn.currencyCode,
                            })
                          : "—"}
                      </s-table-cell>
                    </s-table-row>
                  );
                })}
              </s-table-body>
            </s-table>
          )}
        </s-section>
      )}

      {!appStoreShot && listingAvailable && (
        <s-section slot="aside" heading="Store directory listing">
          <form
            method="post"
            onSubmit={(event) => {
              event.preventDefault();
              submit(event.currentTarget);
            }}
          >
            <input type="hidden" name="intent" value="setListing" />
            <input
              type="hidden"
              name="listed"
              value={listed ? "false" : "true"}
            />
            <s-stack direction="block" gap="base">
              <s-paragraph>
                {listed
                  ? "Your store is listed, so customers and assistants can find it by name in Gooper.io's store directory."
                  : "Your store is hidden from Gooper.io's store directory."}
              </s-paragraph>
              <Explainer summary="What listing publishes">
                <s-paragraph color="subdued">
                  Listing publishes only your store name, website and Gooper.io
                  return page, at /stores, in /llms.txt and to assistants
                  searching the directory. Customers still verify every
                  purchase, by confirming their email or with your store&apos;s
                  Shopify sign-in. Hiding the store doesn&apos;t affect your
                  return portal, your app proxy guide, or returns started from
                  your own website.
                </s-paragraph>
              </Explainer>
              <s-box>
                <s-button type="submit" variant="secondary">
                  {listed
                    ? "Hide my store from the directory"
                    : "List my store in the directory"}
                </s-button>
              </s-box>
            </s-stack>
          </form>
        </s-section>
      )}

      {actionData?.error && (
        <s-banner heading={actionData.heading} tone="critical">
          {actionData.error}
        </s-banner>
      )}

      {privacyResolved && (
        <s-banner heading="Privacy request completed" tone="success">
          The request has been removed from the pending queue.
        </s-banner>
      )}

      <s-section heading="Return automation">
        <s-stack direction="block" gap="base">
          <ReturnAutomationOverview
            automaticRefundsEnabled={policy.automaticRefundsEnabled}
            refundTiming={policy.refundTiming}
            verifiedStoreLinks={linksActive}
            returnWindowDays={String(Math.min(maxDays,policy.returnWindowDays))}
          />
          <s-stack direction="inline" gap="base" alignItems="center">
            <TurnRefundsOff />
            <s-text color="subdued">Stops new automatic refunds. Existing returns are unchanged.</s-text>
          </s-stack>
          {maxDays===59 && <s-banner tone="warning" heading="Order history is limited">
            Automatic returns are limited to 59 days until Shopify grants older order access.
          </s-banner>}
          {!appStoreShot && <MerchantInterview
            context={{shop:interviewShop,currency:policy.currencyCode ?? "",maxDays,listed,
              days:returnWindowDays,limit:maxAutoRefundAmount,timing:refundTiming,
              shipping:returnShippingFee,restocking:restockingFeePercent}}
            onApply={draft=>{
              setReturnWindowDays(String(draft.days));
              setMaxAutoRefundAmount(draft.limit.toFixed(2));
              setRefundTiming(draft.timing);
              setReturnShippingFee(draft.shipping.toFixed(2));
              setRestockingFeePercent(String(draft.restocking));
              setConfirmRules(false);
              setImported(true);
            }}
          />}
          <details className="gooper-policy-editor" open={imported || policy.currencyChanged || policyOpen || actionData?.heading==="Policy not saved"}>
            <summary>
              <s-text type="strong">Edit automation and return policy</s-text>
            </summary>
            <s-box paddingBlockStart="base">
              <form
                method="post"
                noValidate
                onSubmit={(event) => {
                  event.preventDefault();
                  const formData = new FormData();
                  formData.set(
                    "automaticRefundsEnabled",
                    automaticRefundsEnabled ? "true" : "false",
                  );
                  formData.set("returnWindowDays", returnWindowDays);
                  formData.set("maxAutoRefundAmount", maxAutoRefundAmount);
                  formData.set("returnLocationId", returnLocationId);
                  formData.set("refundTiming", refundTiming);
                  formData.set("returnInstructions", returnInstructions);
                  formData.set("returnPolicyUrl", returnPolicyUrl);
                  formData.set(
                    "verifiedStoreLinks",
                    verifiedStoreLinks ? "true" : "false",
                  );
                  formData.set("restockingFeePercent", restockingFeePercent);
                  formData.set("returnShippingFee", returnShippingFee);
                  if (confirmRules) formData.set("confirmRules", "true");
                  submit(policyEdits(policy, formData, finalSaleCollectionIds), { method: "post" });
                }}
              >
                <s-stack direction="block" gap="base">
                  {policy.currencyChanged && <s-banner tone="warning">
                    Your currency changed to {policy.currencyCode}. Review the suggested refund limit and reset shipping fee before saving.
                  </s-banner>}
                  {/* Two groups of settings side by side, so the form is as tall
                as its longer half rather than both halves stacked. */}
                  <s-grid
                    gridTemplateColumns="@container (inline-size <= 700px) 1fr, 1fr 1fr"
                    gap="base"
                  >
                    <s-stack direction="block" gap="base">
                      <s-switch
                        label="Authorize eligible refunds to the original payment method on customer confirmation"
                        checked={automaticRefundsEnabled}
                        onChange={(event) =>
                          setAutomaticRefundsEnabled(
                            event.currentTarget.checked,
                          )
                        }
                      ></s-switch>
                      <s-paragraph color="subdued">
                        When off, customers can get quotes only. Amounts over
                        your limit are blocked. Neither opens a manual review
                        case. When enabled, eligible customers can confirm the
                        exact quote in a supported channel. Refunds go to the
                        original payment method at the time you select below.
                      </s-paragraph>
                      <s-grid
                        gridTemplateColumns="repeat(auto-fit, minmax(220px, 1fr))"
                        gap="base"
                      >
                        <s-number-field
                          label="Return window (days)"
                          min={1}
                          max={maxDays}
                          step={1}
                          error={fieldError("returnWindowDays")} value={returnWindowDays}
                          onChange={(event) =>
                            setReturnWindowDays(event.currentTarget.value)
                          }
                          required
                        ></s-number-field>
                        <s-money-field
                          label={`Maximum automatic refund per request (${policy.currencyCode})`}
                          min={0.01}
                          max={refundLimits(policy.currencyCode).maximum}
                          error={fieldError("maxAutoRefundAmount")} value={maxAutoRefundAmount}
                          onChange={(event) =>
                            setMaxAutoRefundAmount(event.currentTarget.value)
                          }
                          required
                        ></s-money-field>
                        <s-select
                          label="When to refund"
                          error={fieldError("refundTiming")} value={refundTiming}
                          onChange={(event) =>
                            setRefundTiming(event.currentTarget.value)
                          }
                        >
                          <s-option value="IMMEDIATE">
                            As soon as the customer confirms the return
                          </s-option>
                          <s-option value="ON_RECEIPT">
                            After I mark the returned item received
                          </s-option>
                        </s-select>
                        <s-select
                          label="Restock returned items to"
                          error={fieldError("returnLocationId")} value={returnLocationId}
                          onChange={(event) =>
                            setReturnLocationId(event.currentTarget.value)
                          }
                        >
                          <s-option value="">
                            The location that fulfilled the order
                          </s-option>
                          {locations.map((location) => (
                            <s-option key={location.id} value={location.id}>
                              {location.name}
                            </s-option>
                          ))}
                        </s-select>
                      </s-grid>
                      <Explainer summary="About refund timing, restocking and fees">
                        <s-paragraph>
                          Immediate refunds reach customers before you receive
                          or inspect the item, so your store carries the risk if
                          it never comes back. Refunds on receipt approve the
                          return at confirmation, then refund and restock when
                          you mark the item received below.
                        </s-paragraph>
                        <s-paragraph color="subdued">
                          Leave the restock location on the fulfilling location
                          unless you route returns to a dedicated warehouse. If
                          an order was fulfilled from more than one location and
                          you have not chosen one here, received items are
                          recorded as not restocked.
                        </s-paragraph>
                        <s-paragraph color="subdued">
                          For customers signed in to your store, restocking and
                          return shipping fees come from your Shopify return
                          rules (Settings, then Policies). Customers see them in
                          their quote, and Gooper.io deducts them from the
                          refund it submits.
                        </s-paragraph>
                      </Explainer>
                    </s-stack>
                    <s-stack direction="block" gap="base">
                      {!policy.returnRulesConfirmedAt && (
                        <s-banner
                          heading="Confirm rules to turn on AI-assisted returns"
                          tone="info"
                        >
                          Review your fees and final-sale collections, then
                          check the confirmation box before saving.
                        </s-banner>
                      )}
                      {policy.returnRulesMismatch && (
                        <s-banner
                          heading="AI-assisted returns are paused"
                          tone="warning"
                        >
                          {policy.returnRulesMismatch} Check the fees and
                          final-sale collections below against your Shopify
                          return rules, then confirm them below and save.
                        </s-banner>
                      )}
                      <s-switch
                        label="Let customers return through their AI assistant"
                        checked={verifiedStoreLinks}
                        onChange={(event) =>
                          setVerifiedStoreLinks(event.currentTarget.checked)
                        }
                      ></s-switch>
                      <Explainer summary="How AI-assisted returns work">
                        <s-paragraph color="subdued">
                          Customers verify their checkout email to find orders.
                          ChatGPT can quote and check status but cannot submit
                          a return or issue a refund. Where enabled, Claude
                          can submit after the customer confirms the exact
                          quote. Shopify doesn’t apply your return rules to
                          those returns, so Gooper.io applies the fees and
                          final-sale collections below. Turn this off to stop
                          AI-assisted returns; your return portal keeps working.
                        </s-paragraph>
                      </Explainer>
                      <s-grid
                        gridTemplateColumns="repeat(auto-fit, minmax(220px, 1fr))"
                        gap="base"
                      >
                        <s-number-field
                          label="Restocking fee (%)"
                          min={0}
                          max={100}
                          step={0.01}
                          error={fieldError("restockingFeePercent")} value={restockingFeePercent}
                          onChange={(event) =>
                            setRestockingFeePercent(event.currentTarget.value)
                          }
                        ></s-number-field>
                        <s-money-field
                          label={`Return shipping fee (${policy.currencyCode})`}
                          min={0}
                          max={1000}
                          error={fieldError("returnShippingFee")} value={returnShippingFee}
                          onChange={(event) =>
                            setReturnShippingFee(event.currentTarget.value)
                          }
                        ></s-money-field>
                      </s-grid>
                      {fieldError("finalSaleCollectionIds") && <s-text tone="critical">{fieldError("finalSaleCollectionIds")}</s-text>}
                      {canReadProducts && policy.finalSaleCollectionIds
                        .filter(id => !collections.some(collection => collection.id === id))
                        .map(id => (
                          <s-checkbox key={id}
                            label={`Saved collection ${id.split("/").pop()} is outside this list or was deleted. Uncheck to remove it.`}
                            checked={finalSaleCollectionIds.includes(id)}
                            onChange={event => {
                              const checked = event.currentTarget.checked;
                              setFinalSaleCollectionIds(current => checked
                                ? [...current, id] : current.filter(value => value !== id));
                            }}
                          />
                        ))}
                      {canReadProducts ? (
                        collections.length ? (
                          <s-stack direction="block" gap="small-200">
                            <s-text>
                              Final-sale collections (up to{" "}
                              {finalSaleCollectionLimit})
                            </s-text>
                            {collections.map((collection) => {
                              const checked = finalSaleCollectionIds.includes(
                                collection.id,
                              );
                              return (
                                <s-checkbox
                                  key={collection.id}
                                  label={collection.title}
                                  checked={checked}
                                  disabled={
                                    !checked &&
                                    finalSaleCollectionIds.length >=
                                      finalSaleCollectionLimit
                                  }
                                  onChange={(event) => {
                                    const selected =
                                      event.currentTarget.checked;
                                    setFinalSaleCollectionIds((current) =>
                                      selected
                                        ? [...current, collection.id]
                                        : current.filter(
                                            (id) => id !== collection.id,
                                          ),
                                    );
                                  }}
                                ></s-checkbox>
                              );
                            })}
                          </s-stack>
                        ) : (
                          <s-paragraph color="subdued">
                            No current collections were shown. Saved choices stay in effect unless you remove them.
                          </s-paragraph>
                        )
                      ) : (
                        <s-paragraph color="subdued">
                          To mark final-sale collections, approve
                          Gooper.io&apos;s updated permission to read products
                          when Shopify asks.
                        </s-paragraph>
                      )}
                      <s-text-area
                        label="Return instructions for customers and assistants"
                        details={`Shown with every quote, on your public return page, and in your store's Gooper.io agent guide and manifest. Plain text, up to ${instructionsMaxLength} characters.`}
                        maxLength={instructionsMaxLength}
                        rows={4}
                        error={fieldError("returnInstructions")} value={returnInstructions}
                        onChange={(event) =>
                          setReturnInstructions(event.currentTarget.value)
                        }
                      ></s-text-area>
                      <s-url-field
                        label="Return policy page"
                        details="A page on your own store domain, such as your Shopify refund policy."
                        error={fieldError("returnPolicyUrl")} value={returnPolicyUrl}
                        onChange={(event) =>
                          setReturnPolicyUrl(event.currentTarget.value)
                        }
                      ></s-url-field>
                    </s-stack>
                  </s-grid>
                  <s-stack direction="inline" gap="base" alignItems="center">
                    {(!policy.returnRulesConfirmedAt || policy.returnRulesMismatch) && (
                      <s-checkbox
                        label="I confirm these fees and final-sale rules match my Shopify return rules"
                        checked={confirmRules}
                        onChange={(event) => setConfirmRules(event.currentTarget.checked)}
                      />
                    )}
                    <s-button type="submit" variant="primary">
                      Save policy
                    </s-button>
                    <s-badge
                      tone={
                        policy.automaticRefundsEnabled ? "success" : "warning"
                      }
                    >
                      {policy.automaticRefundsEnabled
                        ? "Automatic payments on"
                        : "Quotes only"}
                    </s-badge>
                  </s-stack>
                </s-stack>
              </form>
            </s-box>
          </details>
        </s-stack>
      </s-section>

      {!appStoreShot && (
        <s-section
          slot="aside"
          heading="Add a return button to your storefront (optional)"
        >
          <s-stack direction="block" gap="base">
            <s-paragraph color="subdued">
              Your return portal already works without this. Turning it on adds
              a “Start a return” button to the bottom-right corner of every page
              of your store, plus return details that AI shopping assistants can
              read. It works with every Shopify theme, including older ones.
            </s-paragraph>
            <Explainer summary="How to turn it on and off">
              <s-unordered-list>
                <s-list-item>
                  <s-text type="strong">Turn it on:</s-text> click the button
                  below. Your theme editor opens with it switched on. Click
                  Save.
                </s-list-item>
                <s-list-item>
                  <s-text type="strong">
                    Hide the button, keep AI assistant support:
                  </s-text>{" "}
                  in the theme editor, open App embeds → AI return assistance
                  and untick Show the return button.
                </s-list-item>
                <s-list-item>
                  <s-text type="strong">Turn it off completely:</s-text> go to
                  Online Store → Themes → Customize → App embeds, switch off AI
                  return assistance, then Save. Uninstalling Gooper.io also
                  removes it.
                </s-list-item>
              </s-unordered-list>
            </Explainer>
            <s-box>
              <s-button
                href={siteToolsActivationUrl}
                target="_top"
                variant="secondary"
              >
                {storefrontActive
                  ? "Manage storefront assistance"
                  : "Activate in theme editor"}
              </s-button>
            </s-box>
            <Explainer summary="Test a storefront return without issuing a refund">
              <ol aria-label="Storefront return test steps">
                <li>
                  Use your own Shopify development store. In Settings → Customer
                  accounts, select Customer accounts (not legacy accounts).
                  Use an inbox you control for this test.
                </li>
                <li>
                  Place a test order through the storefront using Shopify’s
                  Bogus Gateway or Shopify Payments test mode. Use that same
                  email at checkout. In Orders, fulfill a return-eligible item.
                  Do not use a real payment or a customer’s order.
                </li>
                <li>
                  In Online Store → Themes, edit an unpublished theme. Under
                  App embeds, enable AI return assistance, select Show the
                  return button, and save. Do not publish the theme.
                </li>
                <li>
                  Open the draft theme’s storefront preview outside the editor
                  in a fresh private window. Choose Start a return, then
                  Continue to my return. If prompted, choose Continue to verify
                  my purchase. Sign in with the checkout email and enter the
                  one-time code Shopify sends to that inbox on Shopify’s sign-in
                  page.
                </li>
                <li>
                  Open View purchases or continue here, find your test order,
                  and choose Get refund quote for the fulfilled item. Check the
                  item, amount, currency, and refund method. Stop at the quote;
                  do not select Confirm return and refund.
                </li>
              </ol>
            </Explainer>
            {storefrontActive && (
              <s-badge tone="success">Active on your published theme</s-badge>
            )}
            {gooperPreview && (
              <s-box>
                <s-button href="/app" icon="exit" variant="secondary">
                  Exit preview
                </s-button>
              </s-box>
            )}
          </s-stack>
        </s-section>
      )}

      {!gooperPreview && !appStoreShot && (
        <s-section heading="Tell AI assistants that Gooper.io handles your returns">
          <s-stack direction="block" gap="base">
            <s-paragraph>
              When a customer asks ChatGPT, Claude or another assistant to
              return something from your store, these point it to Gooper.io.
              Shopify can&apos;t make an assistant use one returns app, so the
              more places say it, the more often assistants follow it.
            </s-paragraph>

            <s-stack direction="block" gap="small-200">
              <s-heading>Your store&apos;s return guide</s-heading>
              <s-paragraph color="subdued">
                Gooper.io keeps the return guide current without editing your theme.
                The default path on your storefront is /apps/refund/agents.md. If you
                changed your app proxy path in Shopify, use that prefix instead.
              </s-paragraph>
            </s-stack>

            <s-stack direction="block" gap="small-200">
              <s-heading>Your refund policy</s-heading>
              <s-paragraph color="subdued">
                {discovery.policy.published
                  ? "Your refund policy starts with a paragraph about returning through Gooper.io."
                  : "Assistants usually read your refund policy when a customer asks about a return. This adds one paragraph to the top of it; the rest stays as you wrote it."}
              </s-paragraph>
              {!discovery.policy.published && (
                <s-box padding="small" background="subdued" borderRadius="base">
                  <s-text color="subdued">{refundPolicyPreview}</s-text>
                </s-box>
              )}
              {discovery.policy.error && (
                <s-text tone="critical">{discovery.policy.error}</s-text>
              )}
              <s-stack direction="inline" gap="base">
                <s-button
                  onClick={() =>
                    void discoveryAction(
                      "publishPolicy",
                      POLICY_SCOPE,
                      discovery.policy.permission,
                    )
                  }
                >
                  {discovery.policy.published
                    ? "Update refund policy"
                    : "Add to refund policy"}
                </s-button>
                {discovery.policy.published && (
                  <s-button
                    variant="tertiary"
                    onClick={() =>
                      void discoveryAction("removePolicy", POLICY_SCOPE, true)
                    }
                  >
                    Remove
                  </s-button>
                )}
              </s-stack>
            </s-stack>

            <s-stack direction="block" gap="small-200">
              <s-heading>Your storefront</s-heading>
              <s-paragraph color="subdued">
                The Gooper.io site tools embed adds return-policy data to every
                page that search engines and assistants read, pointing to
                Gooper.io and its connector.
              </s-paragraph>
              <s-box>
                <s-button href={siteToolsActivationUrl} target="_top" variant="secondary">
                  Turn on in theme editor
                </s-button>
              </s-box>
            </s-stack>

            {discoveryMessage && <s-text tone="critical">{discoveryMessage}</s-text>}
          </s-stack>
        </s-section>
      )}
    </s-page>
  );
}

// Permission for updating the standard Shopify refund policy, not the theme.
const POLICY_SCOPE = "write_legal_policies";

// Keep the independent stop control reachable if a settings dependency
// (for example the location or collection lookup) breaks the dashboard.
export function ErrorBoundary() {
  const error = useRouteError();
  if (isRouteErrorResponse(error) && [401, 403].includes(error.status))
    return boundary.error(error);
  return (
    <s-page heading="Gooper.io">
      <s-section heading="Couldn’t load the dashboard">
        <s-stack direction="block" gap="base">
          <s-paragraph>You can still stop new automatic refunds without saving any settings.</s-paragraph>
          <TurnRefundsOff />
          <s-button href="/app">Reload dashboard</s-button>
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
