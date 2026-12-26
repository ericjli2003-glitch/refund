ALTER TABLE "AgentReturn"
    ADD COLUMN "refundAttemptedAt" TIMESTAMP(3),
    ADD COLUMN "restockRequested" BOOLEAN;
CREATE INDEX "AgentReturn_shop_orderId_idx" ON "AgentReturn"("shop", "orderId");

-- Legacy records without a clear outcome may already have reached Shopify.
UPDATE "AgentReturn" SET "refundAttemptedAt" = "updatedAt"
WHERE "shop" LIKE '%.myshopify.com' AND "returnId" IS NOT NULL
  AND "refundId" IS NULL
  AND "status" IN ('NEEDS_ATTENTION', 'RETURN_OPEN', 'RECEIVING', 'RETRYING');
