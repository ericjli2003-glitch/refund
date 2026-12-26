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
  await prisma.storePolicy.updateMany({
    where: { shop, automaticRefundsEnabled: true },
    data: { automaticRefundsEnabled: false },
  });
}
