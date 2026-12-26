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
  useRouteLoaderData,
  useSubmit,
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";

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
} from "../services/verified-customer-returns.server";
import {
  RETURN_INSTRUCTIONS_MAX_LENGTH,
  cleanReturnInstructions,
  cleanReturnPolicyUrl,
} from "../services/return-guidance.server";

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
  const { authenticatePlanAdmin } = await import("../services/app-plan.server");
  const { admin, session } = await authenticatePlanAdmin(request);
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
    collections = collectionJson.data?.collections.nodes ?? [];
  }

  const [storedPolicy, agentReturns, privacyRequests, discovery] =
    await Promise.all([
      prisma.storePolicy.findUnique({ where: { shop: session.shop } }),
      prisma.agentReturn.findMany({
        where: {
          shop: session.shop,
          archivedAt: showArchived ? { not: null } : null,
        },
        // Keep customer hashes, idempotency keys and line-item snapshots
        // server-side; the dashboard only needs display and action fields.
        select: {
          id: true, orderId: true, orderName: true, createdAt: true, updatedAt: true,
          status: true, returnId: true, refundId: true, refundStatus: true,
          amount: true, currencyCode: true, failureReason: true,
          refundTiming: true, itemReceivedAt: true, archivedAt: true,
        },
        orderBy: { createdAt: "desc" },
        take: 10,
      }),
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
    policy: storedPolicy ?? {
      automaticRefundsEnabled: false,
      returnWindowDays: 30,
      maxAutoRefundAmount: "100.00",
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
    agentReturns: agentReturns.map((agentReturn) => ({
      ...agentReturn,
      archivable: canArchiveReturn(agentReturn),
      retryable: canRetryReturn(agentReturn),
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
        message: error instanceof Error ? error.message : "Please try again.",
      };
    }
    return redirect(
      archived ? "/app?archived_one=true" : "/app?archived=1&restored=true",
    );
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
          ? "Retry did not finish"
          : "The return wasn't marked received",
        error:
          error instanceof Error ? error.message : "The action did not finish.",
      };
    }
    return redirect(retry ? "/app?retried=true" : "/app?received=true");
  }

  if (formData.get("intent") === "resolveReturn") {
    const id = formData.get("agentReturnId");
    if (typeof id !== "string" || !id || formData.get("verified") !== "yes")
      throw new Response("Confirm you checked this return in Shopify.", { status: 400 });
    try {
      await resolveInShopify(session.shop, id);
      return redirect("/app");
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
    return redirect("/app?removed=true");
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

  const returnWindowDays = Number(formData.get("returnWindowDays"));
  const maxAutoRefundAmount = Number(formData.get("maxAutoRefundAmount"));

  if (
    !Number.isInteger(returnWindowDays) ||
    returnWindowDays < 1 ||
    returnWindowDays > 365 ||
    !Number.isFinite(maxAutoRefundAmount) ||
    maxAutoRefundAmount <= 0 ||
    maxAutoRefundAmount > 100_000
  ) {
    throw new Response("Invalid automatic return policy.", { status: 400 });
  }

  const restockingFeePercent = Number(
    formData.get("restockingFeePercent") || 0,
  );
  const returnShippingFee = Number(formData.get("returnShippingFee") || 0);
  const finalSaleCollectionIds = [
    ...new Set(
      formData
        .getAll("finalSaleCollectionIds")
        .filter((value): value is string => typeof value === "string"),
    ),
  ];
  if (
    !Number.isFinite(restockingFeePercent) ||
    restockingFeePercent < 0 ||
    restockingFeePercent > 100 ||
    !Number.isFinite(returnShippingFee) ||
    returnShippingFee < 0 ||
    returnShippingFee > 1_000 ||
    finalSaleCollectionIds.length > FINAL_SALE_COLLECTION_LIMIT ||
    finalSaleCollectionIds.some(
      (id) => !/^gid:\/\/shopify\/Collection\/\d+$/.test(id),
    )
  ) {
    throw new Response("Invalid return rules.", { status: 400 });
  }
  if (finalSaleCollectionIds.length) {
    if (!hasScope(session.scope, RETURN_RULES_SCOPE))
      throw new Response(
        "Approve Gooper.io's permission to read products before choosing final-sale collections.",
        { status: 400 },
      );
    const collectionCheck = await admin.graphql(
      `#graphql
        query FinalSaleCollectionsCheck($ids: [ID!]!) {
          nodes(ids: $ids) { ... on Collection { id } }
        }`,
      { variables: { ids: finalSaleCollectionIds } },
    );
    const found =
      (
        (await collectionCheck.json()) as {
          data?: { nodes: Array<{ id?: string } | null> };
        }
      ).data?.nodes ?? [];
    if (
      finalSaleCollectionIds.some(
        (id) => !found.some((node) => node?.id === id),
      )
    )
      throw new Response("Unknown final-sale collection.", { status: 400 });
  }

  let returnInstructions: string | null;
  let returnPolicyUrl: string | null;
  try {
    returnInstructions = cleanReturnInstructions(
      formData.get("returnInstructions"),
    );
    const directory = await prisma.merchantDirectory.findUnique({
      where: { shop: session.shop },
      select: { primaryDomain: true },
    });
    returnPolicyUrl = cleanReturnPolicyUrl(formData.get("returnPolicyUrl"), [
      session.shop,
      ...(directory ? [directory.primaryDomain] : []),
    ]);
  } catch (error) {
    return {
      heading: "Policy not saved",
      error:
        error instanceof Error
          ? error.message
          : "Check the return guidance fields.",
    };
  }

  const shopResponse = await admin.graphql(`#graphql
    query AutomaticRefundCurrency {
      shop { currencyCode }
      locations(first: 50, includeInactive: false) {
        nodes { id }
      }
    }
  `);
  const shopResult = (await shopResponse.json()) as {
    data?: {
      shop: { currencyCode: string };
      locations: { nodes: Array<{ id: string }> };
    };
  };
  const currencyCode = shopResult.data?.shop.currencyCode;
  if (!currencyCode) {
    throw new Response("Could not determine the store currency.", {
      status: 502,
    });
  }

  // Empty means restock to the location that fulfilled the order. Any other
  // value must be one of this shop's own active locations, never free text.
  const submittedLocation = formData.get("returnLocationId");
  const returnLocationId =
    typeof submittedLocation === "string" && submittedLocation
      ? submittedLocation
      : null;
  if (
    returnLocationId &&
    !shopResult.data?.locations.nodes.some(
      (location) => location.id === returnLocationId,
    )
  ) {
    throw new Response("Unknown restock location.", { status: 400 });
  }

  const policy = {
    automaticRefundsEnabled: formData.get("automaticRefundsEnabled") === "true",
    returnWindowDays,
    maxAutoRefundAmount: maxAutoRefundAmount.toFixed(2),
    currencyCode,
    returnLocationId,
    returnInstructions,
    returnPolicyUrl,
    refundTiming:
      formData.get("refundTiming") === "ON_RECEIPT"
        ? "ON_RECEIPT"
        : "IMMEDIATE",
    verifiedStoreLinks: formData.get("verifiedStoreLinks") === "true",
    restockingFeePercent: String(Math.round(restockingFeePercent * 100) / 100),
    returnShippingFee: returnShippingFee.toFixed(2),
    finalSaleCollectionIds,
    // Saving the policy is the merchant's confirmation that these rules match
    // their Shopify return rules, and clears any earlier mismatch.
    returnRulesConfirmedAt: new Date(),
    returnRulesMismatch: null,
  };
  await prisma.storePolicy.upsert({
    where: { shop: session.shop },
    create: { shop: session.shop, ...policy },
    update: policy,
  });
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
  const {
    fundedSandbox,
    gooperPreview,
    appStoreShot,
    policyShot,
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
    archivedCount,
    listingAvailable,
    listed,
    listingSaved,
    privacyResolved,
    policy,
    siteToolsActivationUrl,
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
  const submit = useSubmit();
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
          <s-button type="submit" variant="secondary">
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

      {saved && (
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
                {showArchived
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
                        {agentReturn.orderName ?? agentReturn.orderId}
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
                                  agentReturn.status !== "NEEDS_ATTENTION" &&
                                  agentReturn.refundStatus === "SUCCESS"
                                    ? "success"
                                    : agentReturn.status === "NEEDS_ATTENTION"
                                      ? "critical"
                                      : agentReturn.status === "NOT_SUBMITTED"
                                        ? "warning"
                                        : "info"
                                }
                              >
                                {describeRefundProgress(agentReturn).title}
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
                              {agentReturn.failureReason && (
                                <s-paragraph>
                                  {agentReturn.failureReason}
                                </s-paragraph>
                              )}
                              {agentReturn.removable &&
                                returnAction(
                                  "removeReturn",
                                  agentReturn.id,
                                  agentReturn.status === "NOT_SUBMITTED"
                                    ? "Shopify turned this request down, so no return or refund exists. Removing it clears it from this list."
                                    : "Shopify never confirmed a return for this request. Check the order in Shopify first; removing it only clears it from Gooper.io so the customer can try again.",
                                  "Remove",
                                )}
                              {agentReturn.retryable &&
                                returnAction(
                                  "retryReturn",
                                  agentReturn.id,
                                  "Retrying checks Shopify first. It refunds the amount the customer confirmed only if the return is still requested or open and no refund exists for it or for the order since the request. A return set to refund on receipt goes back to waiting for its item.",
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
            automaticRefundsEnabled={automaticRefundsEnabled}
            refundTiming={refundTiming}
            verifiedStoreLinks={verifiedStoreLinks}
            returnWindowDays={returnWindowDays}
          />
          <details className="gooper-policy-editor" open={policyOpen}>
            <summary>
              <s-text type="strong">Edit automation and return policy</s-text>
            </summary>
            <s-box paddingBlockStart="base">
              <form
                method="post"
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
                  for (const id of finalSaleCollectionIds)
                    formData.append("finalSaleCollectionIds", id);
                  submit(formData, { method: "post" });
                }}
              >
                <s-stack direction="block" gap="base">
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
                          max={365}
                          step={1}
                          value={returnWindowDays}
                          onChange={(event) =>
                            setReturnWindowDays(event.currentTarget.value)
                          }
                          required
                        ></s-number-field>
                        <s-money-field
                          label={`Maximum automatic refund per request (${policy.currencyCode})`}
                          min={0.01}
                          max={100000}
                          value={maxAutoRefundAmount}
                          onChange={(event) =>
                            setMaxAutoRefundAmount(event.currentTarget.value)
                          }
                          required
                        ></s-money-field>
                        <s-select
                          label="When to refund"
                          value={refundTiming}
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
                          value={returnLocationId}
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
                          heading="Save to turn on AI-assisted returns"
                          tone="info"
                        >
                          Review your fees and final-sale collections, then
                          save to enable assistant quotes for this store.
                        </s-banner>
                      )}
                      {policy.returnRulesMismatch && (
                        <s-banner
                          heading="AI-assisted returns are paused"
                          tone="warning"
                        >
                          {policy.returnRulesMismatch} Check the fees and
                          final-sale collections below against your Shopify
                          return rules, then save.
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
                          final-sale collections below. Saving confirms they
                          match your Shopify return rules. Turn this off to stop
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
                          value={restockingFeePercent}
                          onChange={(event) =>
                            setRestockingFeePercent(event.currentTarget.value)
                          }
                        ></s-number-field>
                        <s-money-field
                          label={`Return shipping fee (${policy.currencyCode})`}
                          min={0}
                          max={1000}
                          value={returnShippingFee}
                          onChange={(event) =>
                            setReturnShippingFee(event.currentTarget.value)
                          }
                        ></s-money-field>
                      </s-grid>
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
                            Your store has no collections to mark as final sale.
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
                        value={returnInstructions}
                        onChange={(event) =>
                          setReturnInstructions(event.currentTarget.value)
                        }
                      ></s-text-area>
                      <s-url-field
                        label="Return policy page"
                        details="A page on your own store domain, such as your Shopify refund policy."
                        value={returnPolicyUrl}
                        onChange={(event) =>
                          setReturnPolicyUrl(event.currentTarget.value)
                        }
                      ></s-url-field>
                    </s-stack>
                  </s-grid>
                  <s-stack direction="inline" gap="base" alignItems="center">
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

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
