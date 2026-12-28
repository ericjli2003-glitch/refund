import { ShopperError } from "./shopper-error.server";
import * as z from "zod/v4";
import type { Prisma } from "@prisma/client";
import prisma from "../db.server";
import { merchantLabel } from "./merchant-label.server";
import { callbackAllowsReturnSubmission } from "./assistant-callback.server";
import { normalizeShopDomain } from "./customer-account.server";
import {
  installedStores,
  normalizeStoreKey,
  storeInstallation,
} from "./store-platform.server";
import {
  appOrigin,
  customerIdentityHashes,
  digest,
  randomToken,
  seal,
  unseal,
  unsealWithRotation,
} from "./customer-security.server";
import {
  emailSubject,
  verifiedLinksAllowed,
  type CustomerAccess,
} from "./verified-customer-returns.server";
import {
  linkStoreByConnectionEmail,
  migrateEmailSubject,
  connectionEmailContext,
  storeLinkEmailContext,
  type OrderEmailLookup,
} from "./connection-email.server";

export { storeLinkEmailContext };

export const agentScopes = [
  "returns:read",
  "returns:quote",
  "returns:submit",
] as const;
export type AgentScope = (typeof agentScopes)[number];

export class AgentAccessError extends Error {
  constructor(
    public readonly code: "invalid_token" | "insufficient_scope",
    public readonly requiredScope?: AgentScope,
  ) {
    super(
      code === "insufficient_scope"
        ? "The customer has not granted this assistant permission for this action."
        : "Customer-approved assistant access is required or has expired.",
    );
  }
}

export class AgentSubmitUnavailableError extends ShopperError {
  constructor() {
    super(
      "This connection can check return options but cannot submit a return. Use the store’s returns page or contact the store. Nothing was submitted.",
    );
  }
}

// An all-stores connection asked for a store it hasn't linked, or whose link
// stopped working. Linking the store again fixes both, unless the store isn't
// set up for returns through assistants.
export class StoreLinkRequiredError extends Error {
  constructor(
    public readonly shop: string,
    public readonly reason:
      | "not_linked"
      | "expired"
      | "email_not_found"
      | "lookup_unavailable"
      | "store_not_ready",
  ) {
    super(
      reason === "lookup_unavailable"
        ? "Order lookup is temporarily unavailable. Try again shortly. Nothing was submitted."
        : reason === "store_not_ready"
        ? `${shop} hasn't set up returns through assistants yet, so this one can't be done in chat. Let the customer know kindly, and suggest the store's own returns page or reaching out to the store. Nothing was submitted.`
        : reason === "email_not_found"
          ? `None of the emails the customer confirmed has an order at ${shop}. Ask warmly, something like "Did you use a different email for that one?", and call link_store with it.`
          : reason === "expired"
            ? `The link to ${shop} stopped working. Use link_store to connect it again; it usually needs nothing from the customer.`
            : `This connection isn't linked to ${shop} yet. Use link_store to connect it; it only takes the customer a moment.`,
    );
  }
}

export function agentResource(shop: string) {
  return new URL(`/mcp/${normalizeShopDomain(shop)}`, appOrigin()).href;
}

// One assistant connection covering every Gooper.io store. It reaches a store's
// purchases through the emails the customer confirmed.
export const allStoresResource = () => new URL("/mcp/stores", appOrigin()).href;

// The short connector address customers paste into their assistant. It opens
// the same connection as /mcp/stores.
export const connectorResource = () => new URL("/mcp", appOrigin()).href;

// Every Gooper.io MCP address opens the same connection to the whole network:
// /mcp/stores, and store addresses (/mcp/<shop>) saved from earlier setup
// pages, which reach every store too.
export function isConnectionResource(value: URL | string | null | undefined) {
  const href = typeof value === "string" ? value : value?.href;
  if (!href) return false;
  if (href === connectorResource() || href === allStoresResource()) return true;
  const prefix = `${appOrigin()}/mcp/`;
  const shop = href.startsWith(prefix) ? href.slice(prefix.length) : "";
  try {
    return Boolean(shop) && agentResource(shop) === href;
  } catch {
    return false;
  }
}

// A connection, and each of its store links, lasts while it's used and ends
// after a year without use.
export const CONNECTION_IDLE_MS = 365 * 86_400_000;
export const STORE_LINK_IDLE_MS = 365 * 86_400_000;
const LINK_USE_RECORD_INTERVAL_MS = 3_600_000;

export const storeLinkCustomerContext = (connectionId: string, shop: string) =>
  `store-link:${connectionId}:${shop}`;

const REFUND_ACCESS_TOKEN = /^Bearer (rfa_[A-Za-z0-9_-]{43})$/i;

const scopeListSchema = z
  .array(z.enum(agentScopes))
  .min(1)
  .max(agentScopes.length)
  .refine((values) => new Set(values).size === values.length);

const connectionGrantSchema = z
  .object({
    connectionId: z.string().uuid(),
    clientId: z.string().trim().min(1).max(2048),
    resource: z.string().url(),
    scopes: scopeListSchema,
  })
  .strict();

// Internal broker primitive, deliberately not exposed by an HTTP or tool
// route. The OAuth broker validates the registered client, exact redirect,
// PKCE, resource and CSRF-protected consent before calling this. The grant
// carries no Shopify credential; store links do. Each grant, including every
// refresh, keeps the connection for another year.
export async function issueConnectionGrant(
  input: unknown,
  now = Date.now(),
  db: Pick<Prisma.TransactionClient, "agentConnection" | "agentAccessGrant"> = prisma,
  issueRefreshToken = false,
) {
  const approved = connectionGrantSchema.parse(input);
  if (!isConnectionResource(approved.resource))
    throw new AgentAccessError("invalid_token");
  const connection = await db.agentConnection.findUnique({
    where: { id: approved.connectionId },
  });
  if (
    !connection ||
    connection.revokedAt ||
    connection.expiresAt.getTime() <= now ||
    connection.clientId !== approved.clientId ||
    approved.scopes.some((scope) => !connection.scopes.includes(scope))
  )
    throw new AgentAccessError("invalid_token");
  const connectionExpiresAt = new Date(now + CONNECTION_IDLE_MS);
  await db.agentConnection.update({
    where: { id: connection.id },
    data: { expiresAt: connectionExpiresAt },
  });
  const accessToken = `rfa_${randomToken()}`;
  const refreshToken = issueRefreshToken ? `rfr_${randomToken()}` : undefined;
  const expiresAt = new Date(now + 60 * 60_000);
  await db.agentAccessGrant.create({
    data: {
      tokenHash: digest(accessToken),
      connectionId: connection.id,
      clientId: approved.clientId,
      resource: approved.resource,
      scopes: approved.scopes,
      expiresAt,
      refreshTokenHash: refreshToken ? digest(refreshToken) : null,
      refreshExpiresAt: refreshToken ? connectionExpiresAt : null,
    },
  });
  return {
    accessToken,
    refreshToken,
    expiresAt,
    refreshExpiresAt: refreshToken ? connectionExpiresAt : undefined,
    scopes: approved.scopes,
  };
}

// Authorizes a connection itself. Only Gooper.io's opaque tokens are accepted,
// never Shopify access tokens, browser cookies, intake links, ID tokens or
// signed return quotes; grants from retired single-store connections have no
// connection and open nothing. Store access is a separate check
// (connectionStore), made for the specific store each tool call names.
export async function authorizeConnection(
  authorization: string | null,
  requiredScope?: AgentScope,
  now = Date.now(),
) {
  const token = authorization?.match(REFUND_ACCESS_TOKEN)?.[1];
  if (!token) throw new AgentAccessError("invalid_token");
  const grant = await prisma.agentAccessGrant.findUnique({
    where: { tokenHash: digest(token) },
    include: { connection: true },
  });
  if (
    !grant ||
    grant.revokedAt ||
    grant.expiresAt.getTime() <= now ||
    !grant.connection ||
    grant.connection.revokedAt ||
    grant.connection.expiresAt.getTime() <= now ||
    grant.connection.clientId !== grant.clientId ||
    !isConnectionResource(grant.resource) ||
    !grant.scopes.length ||
    grant.scopes.some((scope) => !agentScopes.includes(scope as AgentScope))
  )
    throw new AgentAccessError("invalid_token");
  if (
    requiredScope === "returns:submit" &&
    !(await registeredClientAllowsReturnSubmission(grant.clientId))
  )
    throw new AgentSubmitUnavailableError();
  if (requiredScope && !grant.scopes.includes(requiredScope))
    throw new AgentAccessError("insufficient_scope", requiredScope);
  return {
    connectionId: grant.connection.id,
    clientId: grant.clientId,
    scopes: grant.scopes,
  };
}

// The trusted client id comes from the validated access grant. The sealed
// registration recorded its callbacks before OAuth checked the exact callback,
// client and PKCE verifier at code exchange. Existing grants may still list a
// submit scope, so enforce the host restriction on every submit request too.
export async function registeredClientAllowsReturnSubmission(clientId: string) {
  try {
    const client = await prisma.agentOAuthClient.findUnique({
      where: { id: clientId },
      select: { sealedInformation: true },
    });
    if (!client) return false;
    const info = JSON.parse(
      unseal(client.sealedInformation, `agent-client:${clientId}`),
    );
    return info.client_id === clientId &&
      callbackAllowsReturnSubmission(info.redirect_uris);
  } catch {
    return false;
  }
}

type StoreLinkState = {
  connectionId: string;
  shop: string;
  customerSubjectHash: string;
  verifiedBy: string;
  sealedCustomerId: string | null;
  sealedEmail: string | null;
  lastUsedAt: Date;
  session: {
    id: string;
    shop: string;
    accessToken: string | null;
    customerSubjectHash: string | null;
    expiresAt: Date;
  } | null;
};

// How a store link reaches the customer's purchases right now: their live
// Shopify session while it lasts, which applies Shopify's own return rules;
// after that, the customer verified at link time, only where the store allows
// it; otherwise not at all.
export function storeLinkAccess(
  link: StoreLinkState,
  policy: Parameters<typeof verifiedLinksAllowed>[0],
  grantedScopes: string | null | undefined,
  now = Date.now(),
): CustomerAccess | null {
  if (now - link.lastUsedAt.getTime() > STORE_LINK_IDLE_MS) return null;
  const { session } = link;
  if (
    session &&
    session.shop === link.shop &&
    session.accessToken &&
    session.customerSubjectHash === link.customerSubjectHash &&
    session.expiresAt.getTime() > now
  ) {
    try {
      return unseal(session.accessToken, `${session.id}:${link.shop}`);
    } catch {
      // Fall back to the verified customer.
    }
  }
  if (!verifiedLinksAllowed(policy, grantedScopes)) return null;
  try {
    if (link.verifiedBy === "EMAIL") {
      if (!link.sealedEmail) return null;
      const email = unseal(
        link.sealedEmail,
        storeLinkEmailContext(link.connectionId, link.shop),
      );
      return customerIdentityHashes(emailSubject(email)).includes(
        link.customerSubjectHash,
      )
        ? { email }
        : null;
    }
    if (!link.sealedCustomerId) return null;
    const customerId = unseal(
      link.sealedCustomerId,
      storeLinkCustomerContext(link.connectionId, link.shop),
    );
    return customerIdentityHashes(customerId).includes(link.customerSubjectHash)
      ? { customerId }
      : null;
  } catch {
    return null;
  }
}

// The customer's access for one store linked to a connection.
export async function connectionStore(
  connectionId: string,
  shopInput: string,
  now = Date.now(),
  lookup?: OrderEmailLookup,
) {
  const shop = normalizeStoreKey(shopInput);
  const [existing, installed, policy] = await Promise.all([
    prisma.agentStoreLink.findUnique({
      where: { connectionId_shop: { connectionId, shop } },
      include: { session: true },
    }),
    storeInstallation(shop),
    prisma.storePolicy.findUnique({ where: { shop } }),
  ]);
  if (!installed)
    throw new ShopperError("This store is unavailable through Gooper.io.");
  let link = existing;
  let access = link ? storeLinkAccess(link, policy, installed.scope, now) : null;
  if (!access) {
    // Customers connect stores only by email, which needs the store's
    // confirmed return rules; there's no Shopify sign-in to fall back on.
    if (!verifiedLinksAllowed(policy, installed.scope))
      throw new StoreLinkRequiredError(shop, "store_not_ready");
    // One confirmation works at every store: look for orders under the emails
    // this connection confirmed, with nothing for the customer to do.
    const found = await linkStoreByConnectionEmail(connectionId, shop, lookup, now);
    if (found.status === "linked") {
      link = found.link;
      access = storeLinkAccess(found.link, policy, installed.scope, now);
    } else if (found.status === "lookup_unavailable")
      throw new StoreLinkRequiredError(shop, "lookup_unavailable");
    else if (found.status === "store_not_ready")
      throw new StoreLinkRequiredError(shop, "store_not_ready");
    else if (found.status === "no_match")
      throw new StoreLinkRequiredError(shop, "email_not_found");
  }
  if (!link || !access)
    throw new StoreLinkRequiredError(shop, existing ? "expired" : "not_linked");
  // A link can last years while used; move its customer ID onto the current
  // secret so retiring an old secret never silently breaks it.
  let reseal: { sealedCustomerId?: string } = {};
  if (typeof access !== "string" && "customerId" in access && link.sealedCustomerId) {
    const context = storeLinkCustomerContext(connectionId, shop);
    if (!unsealWithRotation(link.sealedCustomerId, context).current)
      reseal = { sealedCustomerId: seal(access.customerId, context) };
  }
  if (typeof access !== "string" && "email" in access && link.sealedEmail) {
    const context = storeLinkEmailContext(connectionId, shop);
    const email = access.email;
    const [currentHash] = customerIdentityHashes(emailSubject(email));
    if (currentHash !== link.customerSubjectHash ||
        !unsealWithRotation(link.sealedEmail, context).current) {
      const { id, connectionEmailId, customerSubjectHash: prior } = link;
      await prisma.$transaction(async (tx) => {
        if (connectionEmailId) {
          const updated = await tx.connectionEmail.updateMany({
            where: { id: connectionEmailId, connectionId },
            data: {
              emailHash: currentHash,
              sealedEmail: seal(email, connectionEmailContext(connectionId)),
            },
          });
          if (!updated.count) throw new StoreLinkRequiredError(shop, "expired");
        }
        const changed = await tx.agentStoreLink.updateMany({
          where: { id, connectionId, shop, customerSubjectHash: prior },
          data: {
            customerSubjectHash: currentHash,
            lastUsedAt: new Date(now),
            sealedEmail: seal(email, context),
          },
        });
        if (!changed.count) throw new StoreLinkRequiredError(shop, "expired");
        await migrateEmailSubject(tx, shop, email);
      });
      return { shop, customerToken: access, customerSubjectHash: currentHash, draftId: null };
    }
  }
  if (
    now - link.lastUsedAt.getTime() > LINK_USE_RECORD_INTERVAL_MS ||
    Object.keys(reseal).length > 0
  )
    await prisma.agentStoreLink.updateMany({
      where: { id: link.id, customerSubjectHash: link.customerSubjectHash },
      data: { lastUsedAt: new Date(now), ...reseal },
    });
  return {
    shop,
    customerToken: access,
    customerSubjectHash: link.customerSubjectHash,
    draftId: typeof access === "string" ? link.session?.draftId : null,
  };
}

// Ends an all-stores connection outright: every grant it issued stops working,
// and its store links, link requests and confirmed emails are deleted.
export async function endConnection(
  db: Pick<
    Prisma.TransactionClient,
    | "agentConnection"
    | "agentAccessGrant"
    | "agentStoreLink"
    | "agentStoreLinkRequest"
    | "emailVerification"
    | "connectionEmail"
  >,
  connectionId: string,
  revokedAt = new Date(),
) {
  await db.agentConnection.updateMany({
    where: { id: connectionId, revokedAt: null },
    data: { revokedAt },
  });
  await db.agentAccessGrant.updateMany({
    where: { connectionId, revokedAt: null },
    data: { revokedAt },
  });
  await db.connectionEmail.deleteMany({ where: { connectionId } });
  await db.emailVerification.deleteMany({ where: { connectionId } });
  await db.agentStoreLink.deleteMany({ where: { connectionId } });
  await db.agentStoreLinkRequest.deleteMany({ where: { connectionId } });
}

// Revoked connections are kept a day so a late replayed token still finds its
// connection revoked rather than missing.
const REVOKED_CONNECTION_RETENTION_MS = 86_400_000;

// Old registrations with no dependent connection, grant or pending flow
// are disposable. Check references in the deletion statement itself.
export function pruneUnusedClients(now = Date.now(), atCapacity=false) {
  const cutoff = new Date(now - (atCapacity? 3_600_000 : 30 * 86_400_000));
  return prisma.$executeRaw`DELETE FROM "AgentOAuthClient" AS client
    WHERE client."createdAt" < ${cutoff.toISOString()}::timestamp
      AND NOT EXISTS (SELECT 1 FROM "AgentConnection" WHERE "clientId" = client.id)
      AND NOT EXISTS (SELECT 1 FROM "AgentOAuthRequest" WHERE "clientId" = client.id)
      AND NOT EXISTS (SELECT 1 FROM "AgentAccessGrant" WHERE "clientId" = client.id)`;
}

// Deletes access that can no longer be used, so nothing is kept longer than
// needed: ended connections (with their grants, store links and link
// requests), store links unused for a year, and expired sign-ins, grants and
// authorization requests. Runs with background maintenance.
// Nothing left to pay, receive or decide.
export const FINISHED_RETURN = { OR: [
  { status: "NOT_SUBMITTED" }, { status: "RESOLVED" },
  { refundStatus: "SUCCESS", itemReceivedAt: { not: null }, status: { in: ["REFUND_RECORDED", "REFUND_SUBMITTED"] } },
] };

export async function pruneExpiredCustomerAccess(now = Date.now()) {
  const current = new Date(now);
  await prisma.$transaction([
    prisma.agentConnection.deleteMany({
      where: {
        OR: [
          { expiresAt: { lt: current } },
          { revokedAt: { lt: new Date(now - REVOKED_CONNECTION_RETENTION_MS) } },
        ],
      },
    }),
    prisma.agentStoreLink.deleteMany({
      where: { lastUsedAt: { lt: new Date(now - STORE_LINK_IDLE_MS) } },
    }),
    prisma.agentStoreLinkRequest.deleteMany({
      where: { expiresAt: { lt: current } },
    }),
    prisma.agentOAuthRequest.deleteMany({ where: { expiresAt: { lt: current } } }),
    prisma.emailVerification.deleteMany({ where: { expiresAt: { lt: current } } }),
    prisma.emailSendWindow.deleteMany({ where: { expiresAt: { lt: current } } }),
    prisma.returnDraft.deleteMany({ where: { expiresAt: { lt: current } } }),
    // Kept through a redaction only until the money was settled.
    prisma.agentReturn.deleteMany({ where: { customerSubjectHash: { startsWith: "redacted-" }, ...FINISHED_RETURN } }),
    prisma.agentAccessGrant.deleteMany({
      where: {
        expiresAt: { lt: current },
        OR: [{ refreshExpiresAt: null }, { refreshExpiresAt: { lt: current } }],
      },
    }),
    prisma.customerReturnSession.deleteMany({
      where: { expiresAt: { lt: current } },
    }),
    pruneUnusedClients(now),
  ]);
}

export async function listConnectionStores(connectionId: string, now = Date.now()) {
  const links = await prisma.agentStoreLink.findMany({
    where: { connectionId },
    include: { session: true },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  const shops = links.map((link) => link.shop);
  const [directory, policies, installs] = await Promise.all([
    prisma.merchantDirectory.findMany({
      where: { shop: { in: shops } },
      select: { shop: true, name: true },
    }),
    prisma.storePolicy.findMany({ where: { shop: { in: shops } } }),
    installedStores(shops),
  ]);
  return links.map((link) => {
    const policy = policies.find((entry) => entry.shop === link.shop);
    const scope = installs.get(link.shop);
    return {
      shop: link.shop,
      name: merchantLabel(directory.find((entry) => entry.shop === link.shop)?.name ?? link.shop),
      active: Boolean(storeLinkAccess(link, policy, scope, now)),
      linkedWith: link.verifiedBy === "EMAIL" ? "email" : "shopify",
      staysLinkedWithoutSignIn: Boolean(
        (link.sealedCustomerId || link.sealedEmail) &&
          verifiedLinksAllowed(policy, scope),
      ),
    };
  });
}

export async function assistantName(clientId: string) {
  const client = await prisma.agentOAuthClient.findUnique({
    where: { id: clientId },
  });
  if (!client) return "Assistant";
  try {
    const info = JSON.parse(
      unseal(client.sealedInformation, `agent-client:${clientId}`),
    ) as { client_name?: string };
    return info.client_name || "Assistant";
  } catch {
    return "Assistant";
  }
}

// Store links belong to the customer at that store, not to the sign-in that
// created them: any later sign-in to the same store can see and remove them.
async function customerStoreLinks(sessionId: string) {
  const owner = await prisma.customerReturnSession.findUnique({
    where: { id: sessionId },
    select: { shop: true, customerSubjectHash: true },
  });
  return owner?.customerSubjectHash
    ? { shop: owner.shop, customerSubjectHash: owner.customerSubjectHash }
    : null;
}

export async function revokeAgentGrant(publicId: string, sessionId: string) {
  // Session ownership is required even when the caller knows an identifier.
  // The identifier is either a single-store grant or an all-stores store link.
  const revoked = await prisma.agentAccessGrant.updateMany({
    where: { publicId, sessionId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  const owned = await customerStoreLinks(sessionId);
  const unlinked = owned
    ? await prisma.$transaction(async tx=>{
        const where={id:publicId,...owned};
        const link=await tx.agentStoreLink.findFirst({where});
        if(!link)return {count:0};
        await tx.$executeRaw`SELECT "id" FROM "AgentConnection" WHERE "id"=${link.connectionId} FOR NO KEY UPDATE`;
        await tx.$executeRaw`INSERT INTO "EmailStoreExclusion" ("connectionEmailId", "shop")
          SELECT "id", ${owned.shop} FROM "ConnectionEmail"
          WHERE "connectionId" = ${link.connectionId} ORDER BY "id" FOR UPDATE
          ON CONFLICT DO NOTHING`;
        await tx.emailVerification.deleteMany({where:{connectionId:link.connectionId,shop:owned.shop}});
        return tx.agentStoreLink.deleteMany({where});
      })
    : { count: 0 };
  return { count: revoked.count + unlinked.count };
}

export async function listAgentGrants(sessionId: string) {
  const owned = await customerStoreLinks(sessionId);
  const [grants, links] = await Promise.all([
    prisma.agentAccessGrant.findMany({
      where: { sessionId, revokedAt: null, expiresAt: { gt: new Date() } },
      select: { publicId: true, clientId: true, scopes: true, expiresAt: true },
      orderBy: { createdAt: "desc" },
      take: 100,
    }),
    owned
      ? prisma.agentStoreLink.findMany({
          where: owned,
          select: {
            id: true,
            lastUsedAt: true,
            sealedCustomerId: true,
            sealedEmail: true,
            connection: { select: { clientId: true, scopes: true } },
            session: { select: { expiresAt: true } },
          },
          take: 100,
        })
      : [],
  ]);
  return Promise.all([
    ...grants.map(async (grant) => ({
      id: grant.publicId,
      name: await assistantName(grant.clientId),
      scopes: grant.scopes,
      expiresAt: grant.expiresAt.toISOString(),
    })),
    ...links.map(async (link) => ({
      id: link.id,
      name: `${await assistantName(link.connection.clientId)} (all-stores connection)`,
      scopes: link.connection.scopes,
      expiresAt: (link.sealedCustomerId || link.sealedEmail
        ? new Date(link.lastUsedAt.getTime() + STORE_LINK_IDLE_MS)
        : (link.session?.expiresAt ?? link.lastUsedAt)
      ).toISOString(),
    })),
  ]);
}

export function agentChallenge(
  resourceMetadataUrl: string,
  error: AgentAccessError,
) {
  return (
    `Bearer resource_metadata="${resourceMetadataUrl}", error="${error.code}"` +
    (error.requiredScope ? `, scope="${error.requiredScope}"` : "")
  );
}
