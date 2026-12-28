import { emailSubject } from "./verified-customer-returns.server";
import { createCustomerReturnsMcpServer } from "../mcp.server";
import {
  authorizeConnection,
  connectionStore,
  listConnectionStores,
  registeredClientAllowsReturnSubmission,
  type AgentScope,
} from "./agent-access.server";
import { handleAgentMcp, returnToolScopes } from "./agent-mcp-http.server";
import {
  linkStoreByConnectionEmail,
  listConnectionEmails,
  removeConnectionEmail,
} from "./connection-email.server";
import { appOrigin, customerIdentityHashes } from "./customer-security.server";
import { maskEmail } from "./email-address.server";
import { linkStore } from "./email-verification.server";
import {
  findConnectionStore,
  resolveConnectionMerchant,
  manualReviewHandoff,
} from "./merchant-lookup.server";

const scopesByTool: Record<string, AgentScope> = {
  ...returnToolScopes,
  find_store: "returns:read",
  list_linked_stores: "returns:read",
  link_store: "returns:read",
  list_confirmed_emails: "returns:read",
  remove_confirmed_email: "returns:read",
};

// The one connection to every Gooper.io store, served at /mcp, /mcp/stores and every
// store's /mcp/<shop> address. Each address advertises its own resource
// metadata, because hosts check that it matches the URL they connected to.
export const handleNetworkMcp = (
  request: Request,
  resourceMetadataPath: string,
) =>
  handleAgentMcp(request, () => {
    const resourceMetadataUrl = new URL(resourceMetadataPath, appOrigin()).href;
    return {
      resourceMetadataUrl,
      continueUrl: new URL("/connect", appOrigin()).href,
      note: "Connect Gooper.io in your assistant to look up purchases and check return options at participating stores.",
      scopesByTool,
      authorize: (authorization, scope) =>
        authorizeConnection(authorization, scope),
      createServer: async (authorization) => {
        const connection = () =>
          authorizeConnection(authorization, "returns:read");
        const { clientId } = await authorizeConnection(authorization);
        const canSubmit =
          await registeredClientAllowsReturnSubmission(clientId);
        return createCustomerReturnsMcpServer({
          resourceMetadataUrl,
          canSubmit,
          // Each call re-checks the connection, then that store's access.
          authorize: async (scope, shop) => {
            const { connectionId } = await authorizeConnection(
              authorization,
              scope,
            );
            const access = await connectionStore(connectionId, shop ?? "");
            return {
              ...access,
              // The shopper's other confirmed emails, unless disconnected from this store.
              otherEmails: async () =>
                (await listConnectionEmails(connectionId))
                  .filter(
                    (entry) =>
                      !entry.excludedShops.includes(access.shop) &&
                      !customerIdentityHashes(
                        emailSubject(entry.email),
                      ).includes(access.customerSubjectHash),
                  )
                  .map((entry) => ({
                    customerToken: { email: entry.email },
                    use: async () => {
                      const linked = await linkStoreByConnectionEmail(
                        connectionId,
                        access.shop,
                        undefined,
                        undefined,
                        entry.email,
                      );
                      return linked.status === "linked"
                        ? linked.link.customerSubjectHash
                        : null;
                    },
                  })),
              historySubjects: async () => {
                const emails = await listConnectionEmails(connectionId);
                return emails
                  .filter((entry) => !entry.excludedShops.includes(access.shop))
                  .flatMap((entry) =>
                    customerIdentityHashes(emailSubject(entry.email)),
                  );
              },
            };
          },
          stores: {
            find: async (merchant, manualReview) => {
              const { connectionId } = await connection();
              return manualReview
                ? manualReviewHandoff(merchant)
                : findConnectionStore(connectionId, merchant);
            },
            resolve: async (merchant) =>
              (
                await resolveConnectionMerchant(
                  (await connection()).connectionId,
                  merchant,
                )
              )?.shop,
            list: async () =>
              listConnectionStores((await connection()).connectionId),
            link: async (merchant, email) =>
              linkStore((await connection()).connectionId, merchant, email),
            emails: {
              list: async () =>
                (
                  await listConnectionEmails((await connection()).connectionId)
                ).map((entry) => ({
                  id: entry.id,
                  email: maskEmail(entry.email),
                  confirmedAt: entry.confirmedAt.toISOString(),
                })),
              remove: async (emailId) =>
                removeConnectionEmail(
                  (await connection()).connectionId,
                  emailId,
                ),
            },
          },
        });
      },
    };
  });
