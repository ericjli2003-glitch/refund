-- Restore merchant review for unsuccessful payments that were reopened.
UPDATE "AgentReturn" SET "status" = 'NEEDS_ATTENTION', "archivedAt" = NULL,
  "resolvedFrom" = NULL, "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
WHERE "shop" LIKE '%.myshopify.com'
  AND "status" IN ('REFUND_SUBMITTED', 'REFUND_RECORDED')
  AND "refundStatus" IN ('FAILED', 'MISMATCH') AND "refundId" IS NOT NULL;
