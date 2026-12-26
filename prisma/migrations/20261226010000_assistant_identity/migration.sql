CREATE TABLE "EmailSendWindow" (
    "key" TEXT NOT NULL PRIMARY KEY,
    "sentAt" TIMESTAMP(3)[] NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "EmailSendWindow_expiresAt_idx" ON "EmailSendWindow"("expiresAt");
CREATE INDEX "AgentOAuthRequest_clientId_idx" ON "AgentOAuthRequest"("clientId");
CREATE INDEX "AgentConnection_clientId_idx" ON "AgentConnection"("clientId");
CREATE INDEX "AgentAccessGrant_clientId_idx" ON "AgentAccessGrant"("clientId");
CREATE INDEX "AgentReturn_shop_customerSubjectHash_idx" ON "AgentReturn"("shop", "customerSubjectHash");
CREATE INDEX "ReturnDraft_shop_orderId_idx" ON "ReturnDraft"("shop", "orderId");
