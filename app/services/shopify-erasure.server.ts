import type { Prisma } from "@prisma/client";
import prisma from "../db.server";

// A row lock alone cannot serialize a reinstall when the session is absent.
export async function lockShopLifecycle(db: Prisma.TransactionClient, shop: string) {
  const key = `shopify-lifecycle:${shop}`;
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

// Both mandatory privacy payloads and app/uninstalled carry a shop domain
// in the signed body. Never use an unrelated header to select a tenant.
export function matchesShop(shop: string, domain: unknown) {
  return domain === shop && /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop);
}

export async function eraseShop(shop: string, triggeredAt?: string) {
  return prisma.$transaction(async (db) => {
    await lockShopLifecycle(db, shop);
    // Lock against concurrent offline token replacement. If a session is
    // inserted after the read, never delete it with a blanket shop filter.
    const sessions = await db.$queryRaw<
      { id: string; lastAuthenticatedAt: Date | null }[]
    >`SELECT "id", "lastAuthenticatedAt" FROM "Session"
      WHERE "shop" = ${shop} ORDER BY "id" FOR UPDATE`;
    // Date.parse also accepts bare years and numeric strings. Only compare
    // explicit instants, including Shopify's fractional-second timestamps.
    const triggered = triggeredAt &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(triggeredAt)
      ? Date.parse(triggeredAt)
      : NaN;
    for (const { lastAuthenticatedAt } of sessions) {
      if (!lastAuthenticatedAt) continue;
      if (!Number.isFinite(triggered)) return new Response(null, { status: 503 });
      if (lastAuthenticatedAt.getTime() > triggered) return new Response();
    }

    // Keep only the anonymous security timeline for its normal retention period.
    await db.personalDataAccess.updateMany({
      where: { shop },
      data: { shop: "redacted", customerSubjectHash: null, resource: null },
    });
    await db.merchantOpportunity.deleteMany({ where: { knownShop: shop } });
    await db.merchantDirectory.deleteMany({ where: { shop } });
    await db.agentStoreLinkRequest.deleteMany({ where: { shop } });
    await db.$queryRaw`SELECT "id" FROM "ConnectionEmail" WHERE "sourceShop" = ${shop} OR "id" IN (SELECT "connectionEmailId" FROM "AgentStoreLink" WHERE "shop" = ${shop}) ORDER BY "id" FOR UPDATE`;
    await db.connectionEmail.updateMany({
      where: { sourceShop:shop, storeLinks:{some:{shop:{not:shop}}} },
      data: { sourceShop:null },
    });
    await db.connectionEmail.deleteMany({where:{sourceShop:shop}});
    await db.connectionEmail.deleteMany({
      where: {
        source: "CHAT",
        sourceShop: null,
        AND: [
          { storeLinks: { some: { shop } } },
          { storeLinks: { none: { shop: { not: shop } } } },
        ],
      },
    });
    await db.agentStoreLink.deleteMany({ where: { shop } });
    await db.emailStoreExclusion.deleteMany({ where: { shop } });
    await db.emailVerification.deleteMany({ where: { shop } });
    await db.customerReturnSession.deleteMany({ where: { shop } });
    await db.returnDraft.deleteMany({ where: { shop } });
    await db.agentOAuthRequest.deleteMany({ where: { shop } });
    await db.agentReturn.deleteMany({ where: { shop } });
    await db.fundedReturnSandbox.deleteMany({ where: { shop } });
    await db.fundedPaymentEvent.deleteMany({ where: { shop } });
    await db.fundedPaymentIntent.deleteMany({ where: { shop } });
    await db.fundedSandboxProviderPayment.deleteMany({ where: { shop } });
    await db.fundedEntitlement.deleteMany({ where: { shop } });
    await db.privacyRequest.deleteMany({ where: { shop } });
    await db.webhookReceipt.deleteMany({ where: { shop } });
    await db.storePolicy.deleteMany({ where: { shop } });
    await db.session.deleteMany({
      where: { shop, id: { in: sessions.map((row) => row.id) } },
    });

    return new Response();
    // A store with years of returns needs longer than Prisma's five seconds.
  }, { timeout: 120_000, maxWait: 30_000 });
}
