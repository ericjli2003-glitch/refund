-- A refund-on-receipt return is never paid before its item is received.
UPDATE "AgentReturn" SET "refundAttemptedAt" = NULL
WHERE "shop" LIKE 'wix-%' AND "refundTiming" = 'ON_RECEIPT'
  AND "itemReceivedAt" IS NULL AND "refundId" IS NULL AND "refundAttemptedAt" IS NOT NULL;

-- Rows without approved terms came from the version that left no mark, so a
-- payment may have been sent. Mark them; Retry then only looks for the refund.
UPDATE "AgentReturn" SET "refundAttemptedAt" = "updatedAt"
WHERE "shop" LIKE 'wix-%' AND "returnId" IS NOT NULL AND "refundId" IS NULL
  AND "refundAttemptedAt" IS NULL AND "approvedRestocking" IS NULL
  AND "status" IN ('NEEDS_ATTENTION','RECEIVING','RETRYING','RETURN_OPEN')
  AND ("refundTiming" IS DISTINCT FROM 'ON_RECEIPT' OR "itemReceivedAt" IS NOT NULL)
  AND "updatedAt" < (now() AT TIME ZONE 'UTC') - INTERVAL '10 minutes';
