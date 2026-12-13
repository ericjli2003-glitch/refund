import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";

import { recordAccess } from "./services/access-log.server";
import { getReturnableOrders } from "./services/automatic-return.server";
import { CustomerAccountApiError } from "./services/customer-account.server";
import {
  chatQuoteNextStep,
  createReturnQuote,
  readBoundQuote,
  submitReturnQuote,
} from "./services/return-quote.server";
import {
  AgentAccessError,
  StoreLinkRequiredError,
  agentChallenge,
  type AgentScope,
} from "./services/agent-access.server";
import {
  getReturnSession,
  markDraftSubmitted,
  notePurchaseLookup,
  saveReturnQuote,
  sealedQuoteFor,
} from "./services/return-draft.server";
import {
  addReturnTracking,
  returnShippingFor,
} from "./services/return-shipping.server";
import { MerchantSelectionRequired, purchaseFollowUp, resolveStore, returningSchema } from "./services/return-wording.server";
import type { CustomerAccess } from "./services/verified-customer-returns.server";
import { returnsChatStyle } from "./services/chat-style.server";
import { gooperMcpIcons } from "./mcp-icons.server";
import { publicReturnGuidance, submittedReturnShipping } from "./services/return-guidance.server";

const itemSchema = z.object({
  lineItemId: z
    .string()
    .min(1)
    .describe("The Shopify line-item ID returned by find_returnable_items"),
  quantity: z.number().int().positive().describe("Quantity to return"),
});

const itemsSchema = z
  .array(itemSchema)
  .min(1)
  .max(50)
  .refine(
    (items) =>
      new Set(items.map((item) => item.lineItemId)).size === items.length,
    "Each line item can appear only once",
  );

const securitySchemes = (scope: AgentScope) => [
  { type: "oauth2", scopes: [scope] },
];

function toolError(error: unknown, resourceMetadataUrl: string) {
  if (error instanceof MerchantSelectionRequired) {
    return { ...json(error.detail), structuredContent: error.detail };
  }
  if (error instanceof AgentAccessError) {
    return {
      isError: true as const,
      content: [{ type: "text" as const, text: error.message }],
      _meta: {
        "mcp/www_authenticate": [agentChallenge(resourceMetadataUrl, error)],
      },
    };
  }
  if (error instanceof StoreLinkRequiredError) {
    const detail = {
      linkRequired: true,
      shop: error.shop,
      reason: error.reason,
      nextTool: error.reason === "store_not_ready" ? null : "link_store",
      returnSubmitted: false,
      refundSubmitted: false,
    };
    return {
      isError: true as const,
      content: [
        { type: "text" as const, text: `${error.message} ${JSON.stringify(detail)}` },
      ],
      structuredContent: detail,
    };
  }
  const message =
    error instanceof Error ? error.message : "The return action failed.";
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
    ...(error instanceof CustomerAccountApiError && error.status === 401
      ? {
          _meta: {
            "mcp/www_authenticate": [
              `Bearer resource_metadata="${resourceMetadataUrl}", error="invalid_token", error_description="The Shopify customer session expired"`,
            ],
          },
        }
      : {}),
  };
}

const json = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
});

const directoryResult = (value: unknown) =>
  value && typeof value === "object" &&
  (("selectionRequired" in value && value.selectionRequired === true) ||
   ("manualReview" in value && value.manualReview === true))
    ? { ...json(value), structuredContent: { ...value } }
    : json(value);

// The signed token authorizes a submission and is thousands of characters
// long; the assistant works with the short quote id instead, and the sealed
// token stays in the customer's own draft.
const withoutToken = <T extends { quoteToken?: string }>(
  value: T,
): Omit<T, "quoteToken"> => {
  const shown = { ...value };
  delete (shown as { quoteToken?: string }).quoteToken;
  return shown;
};

export type StoreDirectoryTools = {
  find: (merchant: string, manualReview?: boolean) => Promise<unknown>;
  link: (merchant: string, email?: string) => Promise<unknown>;
  emails: {
    list: () => Promise<unknown>;
    remove: (emailId: string) => Promise<unknown>;
  };
  list: () => Promise<unknown>;
};

// One server serves both a single store's connection and the all-stores
// connection. With `stores`, every store tool also takes a `store` argument,
// and `authorize` checks that the connection has linked that store.
export function createCustomerReturnsMcpServer({
  authorize,
  resourceMetadataUrl,
  stores,
  canSubmit = true,
}: {
  authorize: (
    scope: AgentScope,
    shop?: string,
  ) => Promise<{
    shop: string;
    // A live Shopify customer session, or a store link's verified customer.
    customerToken: CustomerAccess;
    customerSubjectHash?: string;
    draftId?: string | null;
  }>;
  resourceMetadataUrl: string;
  stores?: StoreDirectoryTools;
  canSubmit?: boolean;
}) {
  const server = new McpServer(
    { name: "Gooper.io returns", version: "0.5.0", icons: gooperMcpIcons() },
    { instructions: canSubmit ? returnsChatStyle :
      "Help the shopper check return eligibility, get a quote, or check an existing return. Nothing can be submitted from this connection. Before looking up purchases, offer to check here or let the shopper contact the store for human help; respect either choice. If a store or item match is uncertain, ask and wait for the shopper to confirm it. Never show tokens, raw IDs or JSON. Describe all quotes as estimates, not money sent. For a return request, direct the shopper to the store's return policy or support contact without claiming you contacted it." },
  );
  // Assistants show these arguments to the customer before they approve a
  // tool, so they are the words the customer used, not Shopify's IDs.
  const storeSchema = z
    .string()
    .min(1)
    .max(255)
    .describe(
      'The store, in the customer\'s own words: its name or website, like "Testing" or "testing.com". Its myshopify.com domain works too.',
    );
  const withStore = <T extends z.ZodRawShape>(shape: T) =>
    (stores ? { store: storeSchema, ...shape } : shape) as T & {
      store?: typeof storeSchema;
    };
  // A store name that fits no store, or more than one, stops here rather than
  // reaching a store the customer never named.
  const storeAccess = async (scope: AgentScope, input: { store?: string }) =>
    authorize(scope, input.store ? await resolveStore(input.store) : undefined);

  if (stores) {
    server.registerTool(
      "find_store",
      {
        title: "Find the store",
        description:
          "Search Gooper.io's directory by business name or website. For human review pass manualReview: true, direct them to the support contact on their receipt and stop. The optional link is instructions only, not a form. Otherwise follow nextStep. When selectionRequired is true, ask the question in the result (or list the candidate names and websites) and wait for the shopper to answer before connecting the store, looking up purchases, or quoting. Do not use a close match automatically, even if only one candidate was returned. After confirmation, pass the confirmed website or shop key to the other tools.",
        inputSchema: {
          merchant: z
            .string()
            .min(1)
            .max(120)
            .describe("Only the store's business name or website"),
          manualReview: z.boolean().optional().describe(
            "For a person to review the return instead of automation. No order lookup, store link, quote or submission.",
          ),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
        _meta: { securitySchemes: securitySchemes("returns:read") },
      },
      async ({ merchant, manualReview }) => {
        try {
          const result = await stores.find(merchant, manualReview);
          return directoryResult(result);
        } catch (error) {
          return toolError(error, resourceMetadataUrl);
        }
      },
    );
    server.registerTool(
      "list_linked_stores",
      {
        title: "See which stores are connected",
        description:
          "Lists the stores this connection is linked to and whether each link is still active. Reconnect an inactive link with link_store.",
        inputSchema: {},
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        _meta: { securitySchemes: securitySchemes("returns:read") },
      },
      async () => {
        try {
          return json({ stores: await stores.list() });
        } catch (error) {
          return toolError(error, resourceMetadataUrl);
        }
      },
    );
    server.registerTool(
      "link_store",
      {
        title: "Connect the store to this chat",
        description:
          "Connects a confirmed store so this connection can see the customer's orders there. If selectionRequired is true, ask the clarification question and wait for a reply; no store was connected. If an email the customer already confirmed has orders at the store, it connects right away with nothing for them to do. With a different email they used at checkout, Gooper.io emails them a one-tap confirmation, no Shopify sign-in and no account needed, and returns a number for them to pick on the confirmation page. Without an email, it asks you to get one. Says so if the store is already connected, or if the store hasn't set up returns through assistants yet; there's no Shopify sign-in to offer instead. Never ask for passwords or sign-in codes in chat.",
        inputSchema: {
          merchant: z
            .string()
            .min(1)
            .max(2048)
            .describe("The store's name or website from find_store"),
          email: z
            .string()
            .max(254)
            .optional()
            .describe("The email the customer used for their order at this store"),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
        _meta: { securitySchemes: securitySchemes("returns:read") },
      },
      async ({ merchant, email }) => {
        try {
          return directoryResult(await stores.link(merchant, email));
        } catch (error) {
          return toolError(error, resourceMetadataUrl);
        }
      },
    );
    server.registerTool(
      "list_confirmed_emails",
      {
        title: "See the emails you've confirmed",
        description:
          "Shows the emails the customer confirmed for this connection, partly hidden. Gooper.io uses them only to find the customer's orders at stores that use Gooper.io, never for marketing. Use when the customer asks which emails Gooper.io has, or wants to remove one.",
        inputSchema: {},
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        _meta: { securitySchemes: securitySchemes("returns:read") },
      },
      async () => {
        try {
          return json({ emails: await stores.emails.list() });
        } catch (error) {
          return toolError(error, resourceMetadataUrl);
        }
      },
    );
    server.registerTool(
      "remove_confirmed_email",
      {
        title: "Forget one of your emails",
        description:
          "Removes one confirmed email from this connection, along with any store it connected. Only when the customer asks to remove it. Use an id from list_confirmed_emails.",
        inputSchema: {
          emailId: z.string().min(1).max(64).describe("The id from list_confirmed_emails"),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: false,
        },
        _meta: { securitySchemes: securitySchemes("returns:read") },
      },
      async ({ emailId }) => {
        try {
          return json(await stores.emails.remove(emailId));
        } catch (error) {
          return toolError(error, resourceMetadataUrl);
        }
      },
    );
  }

  for (const name of ["get_return_session", "check_return_status"] as const) {
    server.registerTool(
      name,
      {
        title:
          name === "get_return_session"
            ? "Pick up where you left off"
            : "Check on your return",
        description:
          "Reads only the authenticated customer's latest Gooper.io draft, any known submission status, and each approved return's shipping: the store's return label link and tracking, and whether the customer can add their own tracking. Use after interruption or an uncertain retry. Never creates a return or refund.",
        inputSchema: withStore({}),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        _meta: { securitySchemes: securitySchemes("returns:read") },
      },
      async (input) => {
        try {
          const context = await storeAccess("returns:read", input);
          if (!context.customerSubjectHash)
            throw new Error("This customer session cannot resume drafts.");
          const customer = {
            shop: context.shop,
            customerSubjectHash: context.customerSubjectHash,
            draftId: context.draftId,
          };
          const session = await getReturnSession(customer);
          const result = {
            ...withoutToken(session),
            quoteId: session.quote?.quoteId ?? null,
            quote: session.quote
              ? { ...withoutToken(session.quote), ...chatQuoteNextStep(session.quote, canSubmit) }
              : null,
            shipping: (await returnShippingFor(customer)).map((shipping) =>
              canSubmit ? shipping : { ...shipping, canAddTracking: false },
            ),
          };
          return {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            structuredContent: result,
          };
        } catch (error) {
          return toolError(error, resourceMetadataUrl);
        }
      },
    );
  }

  server.registerTool(
    "find_returnable_items",
    {
      title: "Find what you can return",
      description:
        "Lists returnable items from the authenticated customer's own recent Shopify orders. Follow the result’s question for one plausible item or several eligible purchases. Wait for the shopper to choose before quoting. If they named one exact eligible item and it is unique, go straight to a quote. Never ask for an order number, a reason or card details.",
      inputSchema: withStore({
        query: z
          .string()
          .max(120)
          .optional()
          .describe("Optional product name or order-number search"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      _meta: { securitySchemes: securitySchemes("returns:read") },
    },
    async (input) => {
      try {
        const { shop, customerToken, customerSubjectHash, draftId } =
          await storeAccess("returns:read", input);
        const { orders } = await getReturnableOrders(shop, customerToken);
        await recordAccess({
          shop,
          actor: "CUSTOMER",
          source: "ASSISTANT",
          action: "READ_CUSTOMER_ORDERS",
          subjectHash: customerSubjectHash,
          recordCount: orders.length,
        });
        if (customerSubjectHash)
          await notePurchaseLookup({ shop, customerSubjectHash, draftId });
        const normalizedQuery = input.query?.trim().toLowerCase();
        const orderNumber = normalizedQuery?.match(/^#?([0-9]+)$/)?.[1];
        const matches = orders
          .map((order) => ({
            orderId: order.id,
            orderName: order.name,
            processedAt: order.processedAt,
            items: order.returnInformation.returnableLineItems.nodes.map(
              (entry) => ({
                lineItemId: entry.lineItem.id,
                title: entry.lineItem.presentmentTitle,
                returnableQuantity: entry.quantity,
                currentTotalPrice: entry.lineItem.currentTotalPrice,
              }),
            ),
            nonReturnableReasons:
              order.returnInformation.nonReturnableSummary
                ?.nonReturnableReasons ?? [],
          }))
          .map((order) => {
            if (!normalizedQuery) return order;
            if (orderNumber)
              return { ...order, items: order.orderName.replace(/^#/, "") === orderNumber ? order.items : [] };
            return {
              ...order,
              items: order.items.filter((item) => item.title.toLowerCase().includes(normalizedQuery)),
            };
          })
          .filter((order) => order.items.length > 0);
        const result = { orders: matches, ...purchaseFollowUp(matches, input.query) };
        return { ...json(result), structuredContent: result };
      } catch (error) {
        return toolError(error, resourceMetadataUrl);
      }
    },
  );

  server.registerTool(
    "quote_return",
    {
      title: "Check your refund amount",
      description: canSubmit
        ? "Calculates the expected refund after any fees, and saves a resumable quote. Never opens a return or sends money. Quote only the shopper's selected item(s) at a confirmed store; ask if a product or order is ambiguous. A quote can cover several orders from that same store. Follow nextStep: if submissionAvailable is false, explain that the store handles the return and stop. If the shopper only asked to check the amount, show the quote and stop. Otherwise present the exact items, fees, amount and timing, then wait for explicit confirmation before calling confirm_return."
        : "Calculates an estimate after any fees. Never opens a return or sends money. Quote only selected items at the confirmed store. Ask if a product or order is ambiguous. Show the quote and tell the shopper to use the store's return policy or support to continue; no submission is available in this chat.",
      inputSchema: withStore({
        returning: returningSchema
          .optional()
          .describe("Each thing going back, in the customer's own words"),
        // The portal and other ID-holding callers keep the exact form.
        orderId: z
          .string()
          .min(1)
          .optional()
          .describe("One order's Shopify ID, when you already have it"),
        items: itemsSchema
          .optional()
          .describe("That order's line items by Shopify ID"),
        orders: z
          .array(z.object({ orderId: z.string().min(1), items: itemsSchema }))
          .min(1)
          .max(5)
          .optional()
          .describe(
            "Items from up to five of this store's orders by Shopify ID, quoted as one refund",
          ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      _meta: { securitySchemes: securitySchemes("returns:quote") },
    },
    async (input) => {
      try {
        const { shop, customerToken, customerSubjectHash, draftId } =
          await storeAccess("returns:quote", input);
        const quote = await createReturnQuote(shop, customerToken, {
          returning: input.returning,
          orderId: input.orderId,
          items: input.items,
          orders: input.orders,
        });
        const draft = customerSubjectHash
          ? await saveReturnQuote({ shop, customerSubjectHash, draftId }, quote)
          : null;
        const view = draft?.quote || quote;
        return json({
          ...withoutToken(view),
          // Without a draft to hold the sealed token, it is the only way back
          // to this quote, so it stays in the reply.
          ...(draft || !canSubmit ? {} : { quoteToken: view.quoteToken }),
          correlationId: draft?.id,
          ...chatQuoteNextStep(view, canSubmit),
        });
      } catch (error) {
        return toolError(error, resourceMetadataUrl);
      }
    },
  );

  if (!canSubmit) return server;

  server.registerTool(
    "confirm_return",
    {
      title: "Submit your return and refund",
      description:
        "Submits the quoted return for each selected order. Call only after the shopper confirms these exact items and refund total, and only if the quote has submissionAvailable true. Pass quote_return's quoteId (or its quoteToken when no quoteId can be used). Briefly tell the shopper you're submitting the return. Report each order's actual result; distinguish refund pending, refund after receipt, and a refund issued to the original payment method. Never claim money was sent just because a return or quote exists. Never paste tool arguments or JSON into chat.",
      inputSchema: withStore({
        quoteId: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe(
            "The quoteId from quote_return; reuse it for retries of the same quote",
          ),
        quoteToken: z
          .string()
          .min(1)
          .max(32_000)
          .optional()
          .describe(
            "Only when quote_return returned a quoteToken instead of a quoteId",
          ),
        customerNote: z.string().max(300).optional(),
        customerConfirmed: z
          .literal(true)
          .describe(
            "True only after the customer says yes to these exact items and this refund total",
          ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      _meta: { securitySchemes: securitySchemes("returns:submit") },
    },
    async (input) => {
      try {
        const { shop, customerToken, customerSubjectHash } = await storeAccess(
          "returns:submit",
          input,
        );
        // The short id is only ever looked up inside this customer's own
        // drafts, so it can never reach another customer's quote.
        if (!input.quoteToken && !input.quoteId)
          throw new Error(
            "Name the quote to submit: pass the quoteId from quote_return.",
          );
        if (input.quoteId && !input.quoteToken && !customerSubjectHash)
          throw new Error(
            "This customer session keeps no saved quote, so confirm with the quoteToken quote_return returned.",
          );
        const quoteToken =
          input.quoteToken ??
          (await sealedQuoteFor(
            { shop, customerSubjectHash: customerSubjectHash! },
            input.quoteId!,
          ));
        const result = await submitReturnQuote(shop, customerToken, {
          quoteToken,
          customerNote: input.customerNote,
          customerConfirmed: input.customerConfirmed,
        });
        if (customerSubjectHash)
          await markDraftSubmitted({ shop, customerSubjectHash }, result,
            readBoundQuote(quoteToken, shop, customerSubjectHash).id);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: result.status,
                  orders: result.orders,
                  orderId: result.orderId,
                  returnId: result.returnId,
                  refundId: result.refundId,
                  submittedRefund: result.amount
                    ? {
                        amount: result.amount,
                        currencyCode: result.currencyCode,
                      }
                    : null,
                  refundStatus: result.refundStatus,
                  paymentMethod: result.paymentMethod,
                  message: result.message,
                  // Null when no return was opened, so nobody is told to ship
                  // an item back for a submission that failed.
                  returnShipping: result.orders.some((order) => order.returnId)
                    ? submittedReturnShipping(await publicReturnGuidance(shop), shop)
                    : null,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (error) {
        return toolError(error, resourceMetadataUrl);
      }
    },
  );

  server.registerTool(
    "add_return_tracking",
    {
      title: "Add your tracking number",
      description:
        "Records the tracking number for a return the authenticated customer is shipping back themselves. Use an agentReturnId from get_return_session or check_return_status shipping entries where canAddTracking is true, and only a tracking number the customer gave you; never invent one. Never overwrites tracking from the store's label and does not change the refund.",
      inputSchema: withStore({
        agentReturnId: z.string().min(1).max(64),
        trackingNumber: z
          .string()
          .min(4)
          .max(40)
          .describe("The carrier tracking number the customer provided"),
        trackingUrl: z
          .string()
          .max(500)
          .optional()
          .describe("Optional https tracking link from the carrier"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      _meta: { securitySchemes: securitySchemes("returns:submit") },
    },
    async (input) => {
      try {
        const { shop, customerSubjectHash } = await storeAccess(
          "returns:submit",
          input,
        );
        if (!customerSubjectHash)
          throw new Error("This customer session cannot update returns.");
        const shipping = await addReturnTracking(
          { shop, customerSubjectHash },
          {
            agentReturnId: input.agentReturnId,
            trackingNumber: input.trackingNumber,
            trackingUrl: input.trackingUrl,
          },
        );
        return {
          content: [{ type: "text", text: JSON.stringify(shipping, null, 2) }],
          structuredContent: shipping,
        };
      } catch (error) {
        return toolError(error, resourceMetadataUrl);
      }
    },
  );

  return server;
}
