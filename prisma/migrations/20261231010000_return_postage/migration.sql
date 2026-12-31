-- CreateTable
CREATE TABLE "PostageAccount" (
    "shop" TEXT NOT NULL,
    "credentials" TEXT NOT NULL,
    "revision" TEXT NOT NULL,

    CONSTRAINT "PostageAccount_pkey" PRIMARY KEY ("shop")
);

-- CreateTable
CREATE TABLE "ReturnPostage" (
    "returnKey" TEXT NOT NULL,
    "shipment" TEXT NOT NULL,
    "rate" TEXT NOT NULL,
    "fulfillment" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReturnPostage_pkey" PRIMARY KEY ("returnKey")
);

-- CreateIndex
CREATE UNIQUE INDEX "ReturnPostage_shipment_key" ON "ReturnPostage"("shipment");

-- AddForeignKey
ALTER TABLE "PostageAccount" ADD CONSTRAINT "PostageAccount_shop_fkey" FOREIGN KEY ("shop") REFERENCES "StorePolicy"("shop") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReturnPostage" ADD CONSTRAINT "ReturnPostage_returnKey_fkey" FOREIGN KEY ("returnKey") REFERENCES "AgentReturn"("id") ON DELETE CASCADE ON UPDATE CASCADE;
