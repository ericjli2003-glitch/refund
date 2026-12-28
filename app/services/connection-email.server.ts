import type { Prisma } from "@prisma/client";
import prisma from "../db.server";
import {
  customerIdentityHash,
  customerIdentityHashes,
  verifyQuoteSignature,
  signQuote,
  unseal,
  seal,
  unsealWithRotation,
} from "./customer-security.server";
import { adminData, adminFor, type AdminGraphql } from "./shopify-admin.server";
import { recordAccess } from "./access-log.server";
import { isWixStore } from "./store-platform.server";
import { wixApiFor } from "./wix/wix-client.server";
import { hasWixOrdersForEmail } from "./wix/wix-returns.server";
import { emailSubject } from "./verified-customer-returns.server";

export const connectionEmailContext = (connectionId: string) =>
  `connection-email:${connectionId}`;
export const storeLinkEmailContext = (connectionId: string, shop: string) =>
  `store-link-email:${connectionId}:${shop}`;

// Whether a store has an order placed with an email. Reading order emails
// needs Shopify's Level 2 protected customer data approval.
export type OrderEmailLookup = (shop: string, email: string) => Promise<boolean>;

const ORDERS_BY_EMAIL = `#graphql
  query OrdersForEmailCheck($query: String!) {
    orders(first: 5, query: $query) { nodes { id email } }
  }
`;

export function orderLookupDenied(error: unknown) {
  return error instanceof Error &&
    /access denied|permission denied|not authorized|missing required scope/i.test(error.message);
}

export async function hasOrdersForEmail(
  shop: string,
  email: string,
  admin?: AdminGraphql,
) {
  if (isWixStore(shop))
    return hasWixOrdersForEmail(shop, email, await wixApiFor(shop));
  const client = admin ?? (await adminFor(shop));
  const { orders } = await adminData<{
    orders: { nodes: Array<{ id: string; email: string | null }> };
  }>(client, ORDERS_BY_EMAIL, { query: `email:"${email}"` }, "Shopify could not look up orders.");
  const matched = orders.nodes.filter(
    (order) => order.email?.toLowerCase() === email,
  );
  // Lets a later redaction that lists only the order find this address.
  await Promise.all(
    matched.map((order) =>
      recordAccess({
        shop,
        actor: "CUSTOMER",
        source: "ASSISTANT",
        action: "MATCH_ORDER_EMAIL",
        subject: emailSubject(email),
        resource: order.id,
        recordCount: 1,
      }),
    ),
  );
  return matched.length > 0;
}

// Only called with an email already proven by a connection. Keep historical
// returns and the saved quote bound to the same store and exact address.
export async function migrateEmailSubject(
  tx: Prisma.TransactionClient,
  shop: string,
  email: string,
) {
  const [customerSubjectHash, ...previous] = customerIdentityHashes(emailSubject(email));
  if (!previous.length) return customerSubjectHash;
  const where = { shop, customerSubjectHash: { in: previous } };
  const data = { customerSubjectHash };
  const drafts = await tx.returnDraft.findMany({
    where: { ...where, sealedQuoteToken: { not: null }, quoteExpiresAt: { gt: new Date() } },
  });
  for (const draft of drafts) {
    const context = `return-draft:${draft.id}:${shop}`;
    let sealedQuoteToken: string;
    try {
      const token = unseal(draft.sealedQuoteToken!, context);
      const quote = verifyQuoteSignature(token) as Record<string, unknown>;
      if (quote.shop !== shop || quote.subject !== draft.customerSubjectHash ||
          quote.id !== draft.quoteId || quote.expiresAt !== draft.quoteExpiresAt?.getTime()) continue;
      sealedQuoteToken = seal(signQuote({ ...quote, subject: customerSubjectHash }), context);
    } catch {
      // Never re-sign a damaged token. The customer must request a fresh quote.
      continue;
    }
    await tx.returnDraft.updateMany({
      where: { ...where, id: draft.id, sealedQuoteToken: draft.sealedQuoteToken },
      data: { ...data, sealedQuoteToken, updatedAt: draft.updatedAt },
    });
  }
  // Preserve the original recency ordering used for draft selection and
  // refund reconciliation.
  await tx.$executeRaw`UPDATE "ReturnDraft" SET "customerSubjectHash" = ${customerSubjectHash}
    WHERE "shop" = ${shop} AND "customerSubjectHash" = ANY(${previous}::text[])`;
  await tx.$executeRaw`UPDATE "AgentReturn" SET "customerSubjectHash" = ${customerSubjectHash}
    WHERE "shop" = ${shop} AND "customerSubjectHash" = ANY(${previous}::text[])`;
  await tx.privacyRequest.updateMany({ where, data });
  await tx.personalDataAccess.updateMany({ where, data });
  return customerSubjectHash;
}

export async function addConnectionEmail(
  db: Pick<Prisma.TransactionClient, "connectionEmail">,
  connectionId: string,
  email: string,
  source: "ONBOARDING" | "CHAT",
  sourceShop?: string,
) {
  const emailHash = customerIdentityHash(emailSubject(email));
  return db.connectionEmail.upsert({
    where: { connectionId_emailHash: { connectionId, emailHash } },
    create: {
      connectionId,
      emailHash,
      sealedEmail: seal(email, connectionEmailContext(connectionId)),
      source,
      sourceShop: sourceShop ?? null,
    },
    update: {},
  });
}

// Most recently confirmed first. Moved onto the current secret when read.
export async function listConnectionEmails(connectionId: string) {
  const rows = await prisma.connectionEmail.findMany({
    where: { connectionId },
    include: { exclusions: { select: { shop: true } } },
    orderBy: { confirmedAt: "desc" },
  });
  const context = connectionEmailContext(connectionId);
  const emails: Array<{
    id: string;
    email: string;
    emailHash: string;
    excludedShops: string[];
    source: string;
    confirmedAt: Date;
  }> = [];
  for (const row of rows) {
    try {
      const opened = unsealWithRotation(row.sealedEmail, context);
      const hashes = customerIdentityHashes(emailSubject(opened.value));
      if (!hashes.includes(row.emailHash)) continue;
      if (!opened.current || row.emailHash !== hashes[0])
        await prisma.connectionEmail
          .updateMany({
            where: { id: row.id },
            data: { emailHash: hashes[0], sealedEmail: seal(opened.value, context) },
          })
          .catch(() => {});
      emails.push({
        id: row.id,
        email: opened.value,
        emailHash: hashes[0],
        excludedShops: row.exclusions?.map((item) => item.shop) ?? [],
        source: row.source,
        confirmedAt: row.confirmedAt,
      });
    } catch {
      // Unreadable once its secret is retired; it can't find orders anyway.
    }
  }
  return emails;
}

// Store links found through the email are removed with it.
export async function removeConnectionEmail(connectionId: string, emailId: string) {
  const { count } = await prisma.connectionEmail.deleteMany({
    where: { id: emailId, connectionId },
  });
  return { removed: count === 1 };
}

// One confirmation works at every store: looks for orders under the
// connection's confirmed emails and links the store to the first that has
// some. `only` limits the search to one address.
export async function linkStoreByConnectionEmail(
  connectionId: string,
  shop: string,
  lookup: OrderEmailLookup = hasOrdersForEmail,
  now = Date.now(),
  only?: string,
) {
  const emails = (await listConnectionEmails(connectionId)).filter(
    (entry) => (!only || entry.email === only) && !entry.excludedShops.includes(shop),
  );
  if (!emails.length) return { status: "no_emails" as const };
  for (const entry of emails) {
    let found: boolean;
    try {
      found = await lookup(shop, entry.email);
    } catch (error) {
      if (orderLookupDenied(error)) return { status: "store_not_ready" as const };
      return { status: "lookup_unavailable" as const };
    }
    if (!found) continue;
    const linkData = {
      verifiedBy: "EMAIL",
      customerSubjectHash: entry.emailHash,
      sealedEmail: seal(entry.email, storeLinkEmailContext(connectionId, shop)),
      connectionEmailId: entry.id,
      sealedCustomerId: null,
      sessionId: null,
      lastUsedAt: new Date(now),
    };
    const link = await prisma.$transaction(async (tx) => {
      // The lookup can finish after a redaction, disconnect or removal.
      // Lock the confirmation and re-check before writing a link.
      const live = await tx.connectionEmail.updateMany({
        where: { id: entry.id, connectionId },
        data: { emailHash: entry.emailHash },
      });
      if (!live.count || await tx.emailStoreExclusion.findUnique({
        where: { connectionEmailId_shop: { connectionEmailId: entry.id, shop } },
      })) return null;
      await migrateEmailSubject(tx, shop, entry.email);
      return tx.agentStoreLink.upsert({
        where: { connectionId_shop: { connectionId, shop } },
        create: { connectionId, shop, ...linkData },
        update: { ...linkData, createdAt: new Date(now) },
        include: { session: true },
      });
    });
    if (!link) continue;
    return { status: "linked" as const, link };
  }
  return { status: "no_match" as const };
}

// Which of these stores the connection's customer has bought from, so a search
// that matches several similarly named stores can settle on the one with their
// orders. A store already linked counts; otherwise the confirmed emails are
// looked up. Stores that can't be checked are left out rather than guessed.
// Only the connection's own customer sees the answer.
export async function storesWithCustomerOrders(
  connectionId: string,
  shops: string[],
  lookup: OrderEmailLookup = hasOrdersForEmail,
) {
  const result = new Map<string, boolean>();
  const linked = await prisma.agentStoreLink.findMany({
    where: { connectionId, shop: { in: shops } },
    select: { shop: true },
  });
  for (const link of linked) result.set(link.shop, true);
  const emails = await listConnectionEmails(connectionId);
  if (!emails.length) return result;
  await Promise.all(
    shops
      .filter((shop) => !result.has(shop))
      .map(async (shop) => {
        for (const entry of emails) {
          if (entry.excludedShops.includes(shop)) continue;
          try {
            if (await lookup(shop, entry.email)) {
              result.set(shop, true);
              return;
            }
          } catch {
            return;
          }
        }
        result.set(shop, false);
      }),
  );
  return result;
}
