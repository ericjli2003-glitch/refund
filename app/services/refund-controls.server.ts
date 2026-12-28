import prisma from "../db.server";

export async function refundsEnabled(shop: string) {
  const policy = await prisma.storePolicy.findUnique({
    where: { shop },
    select: { automaticRefundsEnabled: true },
  });
  return policy?.automaticRefundsEnabled ?? false;
}

// A missing policy is already off. Do not create one or reset other settings.
export async function turnRefundsOff(shop: string) {
  // A simultaneous settings save must see a new version even if both
  // operations started within the same millisecond or refunds were off.
  await prisma.$executeRaw`
    UPDATE "StorePolicy" SET "automaticRefundsEnabled" = false,
      "updatedAt" = GREATEST("updatedAt" + interval '1 millisecond',
        clock_timestamp() AT TIME ZONE 'UTC')
    WHERE "shop" = ${shop}`;
}
