import type { ActionFunctionArgs } from "react-router";

import { eraseShop, matchesShop } from "../services/shopify-erasure.server";
import prisma from "../db.server";
import { authenticate } from "../shopify.server";
import { customerIdentityHashes } from "../services/customer-security.server";
import { normalizeEmail } from "../services/email-verification.server";
import { FINISHED_RETURN } from "../services/agent-access.server";
import { emailSubject } from "../services/verified-customer-returns.server";

function customerIdFromPayload(payload: Record<string, unknown>) {
  const customer = payload.customer;
  if (!customer || typeof customer !== "object" || !("id" in customer)) {
    return null;
  }

  const id = customer.id;
  if (typeof id === "number" && !Number.isSafeInteger(id)) return null;
  return (typeof id === "string" || typeof id === "number") &&
    /^(?:gid:\/\/shopify\/Customer\/)?[1-9]\d*$/.test(String(id))
    ? String(id)
    : null;
}

// Only accept exact Shopify order identifiers from the authenticated body.
// A checkout address can differ from the profile address. A basket may also
// contain the requested order somewhere other than its first position.
function orderIds(ids: unknown) {
  if (!Array.isArray(ids)) return [];
  return ids.flatMap((value) => {
    if (typeof value !== "string" && !Number.isSafeInteger(value)) return [];
    const id = /^(?:gid:\/\/shopify\/Order\/)?([1-9]\d*)$/.exec(String(value))?.[1];
    return id ? [`gid://shopify/Order/${id}`] : [];
  });
}
async function orderSubjects(shop: string, orders: string[]) {
  if (!orders.length) return [];
  // "shared": the address was also seen on an order the request doesn't list.
  return prisma.$queryRaw<Array<{ hash: string; shared: boolean }>>`
    SELECT hash, bool_or(NOT listed) AS shared FROM (
      SELECT "customerSubjectHash" AS hash, "orderId" = ANY(${orders}::text[]) AS listed
        FROM "AgentReturn" WHERE "shop" = ${shop}
      UNION ALL
      SELECT "customerSubjectHash", "orderId" = ANY(${orders}::text[]) OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof("quoteSnapshot"->'orders') = 'array'
              THEN "quoteSnapshot"->'orders' ELSE '[]'::jsonb END
          ) item WHERE item->>'orderId' = ANY(${orders}::text[]))
        FROM "ReturnDraft" WHERE "shop" = ${shop}
      UNION ALL
      SELECT "customerSubjectHash", "resource" = ANY(${orders}::text[])
        FROM "PersonalDataAccess" WHERE "shop" = ${shop} AND "resource" LIKE 'gid://shopify/Order/%'
    ) seen WHERE hash IS NOT NULL GROUP BY hash HAVING bool_or(listed)`;
}

export const action = async ({ request }: ActionFunctionArgs) => {
  const { payload, shop, topic, webhookId, triggeredAt } =
    await authenticate.webhook(request);
  if (!["CUSTOMERS_DATA_REQUEST", "CUSTOMERS_REDACT", "SHOP_REDACT"].includes(String(topic)))
    return new Response(null, { status: 400 });
  if (!matchesShop(shop, payload?.shop_domain)) return new Response(null, { status: 400 });
  if (topic === "SHOP_REDACT") {
    if ("customer" in payload) return new Response(null, { status: 400 });
    return eraseShop(shop, triggeredAt);
  }
  const numericCustomerId = customerIdFromPayload(payload);
  // Match every configured secret so records hashed before a rotation are
  // still redacted and reported, not silently missed.
  const customerIdHashes = numericCustomerId
    ? customerIdentityHashes(
        numericCustomerId.startsWith("gid://shopify/Customer/")
          ? numericCustomerId
          : `gid://shopify/Customer/${numericCustomerId}`,
      )
    : [];
  // Store links confirmed by order email are keyed by that email instead.
  const payloadEmail =
    payload.customer &&
    typeof payload.customer === "object" &&
    "email" in payload.customer &&
    typeof payload.customer.email === "string"
      ? payload.customer.email
      : null;
  let emailHashes: string[] = [];
  try {
    if (payloadEmail)
      emailHashes = customerIdentityHashes(emailSubject(normalizeEmail(payloadEmail)));
  } catch {
    // A malformed email matches nothing.
  }
  const orders = topic === "CUSTOMERS_REDACT" ? payload.orders_to_redact : payload.orders_requested;
  const requestedIds = orderIds(orders);
  if (
    orders !== undefined &&
    (!Array.isArray(orders) || requestedIds.length !== orders.length)
  )
    return new Response(null, { status: 400 });
  const checkout =
    topic === "CUSTOMERS_REDACT" ? await orderSubjects(shop, requestedIds) : [];
  const ownHashes = [...customerIdHashes, ...emailHashes];
  const checkoutHashes = checkout
    .filter((row) => !row.shared)
    .map((row) => row.hash);
  const sharedHashes = checkout
    .filter((row) => row.shared && !ownHashes.includes(row.hash))
    .map((row) => row.hash);
  // Erasing with no orders listed goes by who the customer is, not by order.
  const limited =
    Array.isArray(orders) &&
    (topic !== "CUSTOMERS_REDACT" || requestedIds.length > 0);
  const inScope = limited ? {orderId:{in:requestedIds}} : {};
  const subjectHashes = [...new Set([...customerIdHashes, ...emailHashes, ...checkoutHashes])];
  const customerSubjectHash = { in: subjectHashes };

  if (topic === "CUSTOMERS_REDACT") {
    if (!subjectHashes.length) {
      throw new Error(
        "Customer redaction payload is missing a usable identity.",
      );
    }
    // Someone else also uses these addresses: erase only what names a listed order.
    const sharedDrafts = sharedHashes.length ? (await prisma.returnDraft.findMany({
      where:{shop,customerSubjectHash:{in:sharedHashes}},select:{id:true,orderId:true,quoteSnapshot:true},
    })).filter(draft=>[{orderId:draft.orderId},...((draft.quoteSnapshot as {orders?:{orderId?:string}[]}|null)?.orders ?? [])]
      .some(order=>order.orderId && requestedIds.includes(order.orderId))).map(draft=>draft.id) : [];
    const returnScope = {OR:[{customerSubjectHash:{in:customerIdHashes}},limited ? inScope : {customerSubjectHash}]};
    // Deleting the customer's sessions also removes their assistant grants.
    // Store links outlive sessions, so they are deleted directly.
    await prisma.$transaction([
      // Lock matching confirmations before deleting links. Automatic linking
      // takes the same row lock and rechecks the exclusion after order lookup.
      prisma.$executeRaw`INSERT INTO "EmailStoreExclusion" ("connectionEmailId", "shop")
        SELECT "id", ${shop} FROM "ConnectionEmail"
        WHERE "emailHash" = ANY(${subjectHashes}::text[])
        ORDER BY "id" FOR UPDATE
        ON CONFLICT DO NOTHING`,
      prisma.connectionEmail.updateMany({
        where:{sourceShop:shop,emailHash:customerSubjectHash,storeLinks:{some:{shop:{not:shop}}}},
        data:{sourceShop:null},
      }),
      prisma.agentStoreLink.deleteMany({ where: { shop, customerSubjectHash } }),
      prisma.emailVerification.deleteMany({
        where: { shop, emailHash: customerSubjectHash },
      }),
      // Remove confirmations collected by this store, not independent
      // confirmations at other stores or during account setup.
      prisma.connectionEmail.deleteMany({
        where: { sourceShop: shop, emailHash: customerSubjectHash },
      }),
      // A chat address whose own store was erased earlier and that no store uses now.
      prisma.connectionEmail.deleteMany({
        where: { source:"CHAT", sourceShop:null, emailHash: customerSubjectHash, storeLinks:{none:{}} },
      }),
      prisma.customerReturnSession.deleteMany({
        where: { shop, customerSubjectHash },
      }),
      prisma.returnDraft.deleteMany({ where: { shop, OR:[{customerSubjectHash},{id:{in:sharedDrafts}}] } }),
      prisma.postageJob.deleteMany({ where: { record: { shop, ...returnScope } } }),
      prisma.returnPostage.deleteMany({ where: { record: { shop, ...returnScope } } }),
      prisma.agentReturn.deleteMany({
        where:{shop,AND:[returnScope,FINISHED_RETURN]},
      }),
      prisma.agentReturn.updateMany({
        where:{shop,...returnScope},
        data:{customerSubjectHash:"redacted-"+crypto.randomUUID(),orderName:null,
          trackingNumber:null,trackingDeliveryId:null,trackingUrl:null,trackingPendingAt:null,failureReason:null},
      }),
      prisma.privacyRequest.deleteMany({
        where: { shop, customerSubjectHash },
      }),
      // The access log keeps its rows so the record of who reached this
      // customer's data survives, with the identifier removed so the rows no
      // longer point at a person.
      prisma.personalDataAccess.updateMany({
        where: { shop, OR: [{customerSubjectHash}, {resource: {in: requestedIds}}] },
        data: { customerSubjectHash: null, resource: null },
      }),
    ]);
  }

  if (topic === "CUSTOMERS_DATA_REQUEST") {
    if (!subjectHashes.length && !requestedIds.length) {
      throw new Error("Customer data request is missing a usable identity.");
    }
    const records = await prisma.agentReturn.findMany({
      where: limited ? { shop, ...inScope } : { shop, customerSubjectHash },
      select: {
        orderId: true,
        orderName: true,
        returnId: true,
        postage: { select: { shipment: true, state: true } },
        refundId: true,
        status: true,
        returnStatus: true,
        refundStatus: true,
        amount: true,
        currencyCode: true,
        requestedLineItems: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    const drafts = await prisma.returnDraft.findMany({
      where: { shop, customerSubjectHash, ...inScope },
      select: {
        id: true,
        stage: true,
        orderId: true,
        orderName: true,
        selectedItems: true,
        quoteSnapshot: true,
        quoteExpiresAt: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    const returns = records.map((record) => ({
      ...record,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
    }));
    const grants = await prisma.agentAccessGrant.findMany({
      where: { shop, customerSubjectHash },
      select: {
        clientId: true,
        resource: true,
        scopes: true,
        createdAt: true,
        expiresAt: true,
        revokedAt: true,
      },
    });
    const authorizations = await prisma.agentOAuthRequest.findMany({
      where: { shop, session: { customerSubjectHash } },
      select: {
        clientId: true,
        resource: true,
        scopes: true,
        status: true,
        createdAt: true,
        expiresAt: true,
      },
    });
    const storeLinks = await prisma.agentStoreLink.findMany({
      where: { shop, customerSubjectHash },
      select: {
        createdAt: true,
        lastUsedAt: true,
        connection: { select: { clientId: true, scopes: true } },
      },
    });
    const confirmedEmails = await prisma.connectionEmail.findMany({
      where: { sourceShop: shop, emailHash: customerSubjectHash },
      select: {
        confirmedAt: true,
        connection: { select: { clientId: true } },
      },
    });
    const reportData = {
      returns,
      returnDrafts: drafts.filter(value=>{
        if(!limited) return true;
        const snapshot=value.quoteSnapshot as {orders?:{orderId?:string}[]}|null;
        return !snapshot || (Array.isArray(snapshot.orders) &&
          snapshot.orders.every(o=>o?.orderId && requestedIds.includes(o.orderId)));
      }).map((value) => ({
        ...value,
        quoteExpiresAt: value.quoteExpiresAt?.toISOString() ?? null,
        createdAt: value.createdAt.toISOString(),
        updatedAt: value.updatedAt.toISOString(),
      })),
      assistantAuthorizations: authorizations.map((value) => ({
        ...value,
        createdAt: value.createdAt.toISOString(),
        expiresAt: value.expiresAt.toISOString(),
      })),
      assistantAccess: grants.map((grant) => ({
        ...grant,
        createdAt: grant.createdAt.toISOString(),
        expiresAt: grant.expiresAt.toISOString(),
        revokedAt: grant.revokedAt?.toISOString() ?? null,
      })),
      assistantStoreLinks: storeLinks.map((link) => ({
        clientId: link.connection.clientId,
        scopes: link.connection.scopes,
        createdAt: link.createdAt.toISOString(),
        lastUsedAt: link.lastUsedAt.toISOString(),
      })),
      assistantConfirmedEmails: confirmedEmails.map((entry) => ({
        clientId: entry.connection.clientId,
        confirmedAt: entry.confirmedAt.toISOString(),
        confirmedIn: "chat about this store",
      })),
    };
    await prisma.privacyRequest.upsert({
      where: { id: webhookId },
      create: {
        id: webhookId,
        shop,
        type: String(topic),
        customerSubjectHash: subjectHashes[0],
        reportData,
      },
      // A retry of an already delivered request keeps its original snapshot.
      update: {},
    });
  }

  return new Response();
};
