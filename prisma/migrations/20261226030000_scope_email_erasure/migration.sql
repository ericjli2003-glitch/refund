CREATE TABLE "EmailStoreExclusion" (
    "connectionEmailId" TEXT NOT NULL REFERENCES "ConnectionEmail"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "shop" TEXT NOT NULL,
    PRIMARY KEY ("connectionEmailId", "shop")
);
CREATE INDEX "EmailStoreExclusion_shop_idx" ON "EmailStoreExclusion"("shop");
CREATE INDEX "MerchantDirectory_aliases_idx" ON "MerchantDirectory" USING GIN ("aliases");
