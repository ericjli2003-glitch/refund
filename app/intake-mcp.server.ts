import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { returnsChatStyle } from "./services/chat-style.server";
import { findStore, manualReviewHandoff } from "./services/merchant-lookup.server";
import { resolveStore, MerchantSelectionRequired, MerchantUnresolved } from "./services/return-wording.server";
import {
  intakeSchema,
  startReturnIntake,
} from "./services/return-intake.server";
import { gooperMcpIcons } from "./mcp-icons.server";

// Only the authenticated app-proxy handler may supply a bound shop. Never take
// this value from JSON-RPC arguments or an unsigned query parameter.
export function createIntakeMcpServer(shop?: string) {
  const server = new McpServer(
    { name: "Gooper.io merchant return intake", version: "0.3.0", icons: gooperMcpIcons() },
    { instructions: returnsChatStyle },
  );
  // A merchant-bound proxy endpoint already knows its store; only the global
  // endpoint searches across stores.
  if (!shop)
    server.registerTool(
      "find_store",
      {
        title: "Find the store",
        description:
          "Search Gooper.io's directory of listed Shopify stores by business name or website. If the shopper wants human review use manualReview: true, direct them to the support contact on their receipt and stop. The optional link is instructions only, not a form. Otherwise only proceed without asking when there is one exact match. When selectionRequired is true, ask the result's question and wait; even a single partial or similar suggestion is not a confirmed store. If none match, let the customer know kindly and stop. Send only a business name or domain, never customer, order, item, payment or sign-in details. Doesn't read purchases, start a return, or refund money.",
        inputSchema: {
          merchant: z
            .string()
            .min(1)
            .max(120)
            .describe("Only the store's business name or website."),
          manualReview: z.boolean().optional().describe(
            "Get direct store contact instructions instead of starting an automated return.",
          ),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
        _meta: { securitySchemes: [{ type: "noauth" }] },
      },
      async ({ merchant, manualReview }) => {
        try {
          const result = manualReview
            ? await manualReviewHandoff(merchant)
            : await findStore(merchant);
          return {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result,
          };
        } catch {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "Store search isn't available right now. Let the customer know kindly and suggest trying again shortly. Don't start a return; nothing was submitted.",
              },
            ],
          };
        }
      },
    );
  server.registerTool(
    "start_return",
    {
      title: "Start your return",
      description:
        "Find a connected merchant and prepare a secure purchase-verification link. If the result requires store selection, ask the shopper to confirm before starting. If no merchant matches, stop; Gooper.io records only the business name/domain privately for its operator. Do not request a URL fallback, substitute another store/item, or contact the merchant. Does not read purchases, create a return, or refund money. No Gooper.io account is required.",
      inputSchema: shop ? intakeSchema.omit({ merchant: true }) : intakeSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      _meta: { securitySchemes: [{ type: "noauth" }] },
    },
    async (input) => {
      try {
        const supplied = shop ?? intakeSchema.parse(input).merchant;
        try {
          if (!shop) await resolveStore(supplied);
        } catch (error) {
          if (error instanceof MerchantSelectionRequired) {
            return {
              content: [{ type: "text", text: JSON.stringify(error.detail) }],
              structuredContent: error.detail,
            };
          }
          if (!(error instanceof MerchantUnresolved)) throw error;
        }
        const result = await startReturnIntake({ ...input, merchant: supplied });
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Gooper.io couldn't find that store. Let the customer know kindly that it may not offer returns through Gooper.io yet, and stop without starting a return, substituting another store or item, asking for a URL, or contacting the store yourself. Nothing was submitted.",
            },
          ],
        };
      }
    },
  );
  return server;
}
