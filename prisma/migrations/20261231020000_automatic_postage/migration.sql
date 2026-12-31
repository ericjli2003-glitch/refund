-- CreateTable
CREATE TABLE "PostageJob" (
    "returnKey" TEXT NOT NULL,
    "revision" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "nextAttempt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PostageJob_pkey" PRIMARY KEY ("returnKey")
);

-- CreateIndex
CREATE INDEX "PostageJob_status_nextAttempt_idx" ON "PostageJob"("status", "nextAttempt");

-- AddForeignKey
ALTER TABLE "PostageJob" ADD CONSTRAINT "PostageJob_returnKey_fkey" FOREIGN KEY ("returnKey") REFERENCES "AgentReturn"("id") ON DELETE CASCADE ON UPDATE CASCADE;
