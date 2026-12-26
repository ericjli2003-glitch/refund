ALTER TABLE "AgentReturn"
  ADD COLUMN "approvedRestocking" TEXT,
  ADD COLUMN "approvedShipping" TEXT;

UPDATE "AgentReturn" SET "refundAttemptedAt" = "updatedAt"
WHERE "shop" LIKE 'wix-%' AND "returnId" IS NOT NULL AND "refundId" IS NULL
  AND "refundAttemptedAt" IS NULL AND "status" IN ('NEEDS_ATTENTION','RECEIVING','RETRYING','RETURN_OPEN');
