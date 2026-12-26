ALTER TABLE "AgentReturn" ADD COLUMN "resolvedFrom" TEXT;

UPDATE "AgentReturn" SET "refundAttemptedAt" = NULL
WHERE "shop" LIKE '%.myshopify.com' AND "returnId" IS NOT NULL
  AND "refundId" IS NULL AND "refundStatus" IS NULL
  AND "refundAttemptedAt" = "updatedAt" AND "status" = 'NEEDS_ATTENTION'
  AND "failureReason" IN (
    'Shopify could not verify the full refund through the original payment processor. No payment was submitted; contact the merchant about this return.',
    'Shopify no longer shows this return on the original order. No refund was issued.',
    'Shopify did not return the approved return''s line items. No refund was submitted.',
    'Shopify could not calculate a refund to the original payment method for this return. No refund was issued.',
    'The refund amount changed after confirmation. The return is open, but no refund was issued.',
    'Shopify approved a smaller quantity than the customer confirmed. No refund was issued.',
    'Shopify''s approved return does not cover every confirmed item. No refund was issued.'
  );
