import { Prisma } from "@prisma/client";
import prisma from "../../db.server";
import type { Money } from "../automatic-return.server";
import { ReturnNotCreatedError, type RequestedItem } from "../return-guards.server";
import { refusedReturn } from "../shopper-error.server";
import type { WixApi } from "./wix-api.server";
import { wixApiFor } from "./wix-client.server";
import * as wixReturns from "./wix-returns.server";

// The two calls that move money or stock, replaceable in tests.
export type WixReturnDeps = Pick<
  typeof wixReturns,
  "refundWixReturn" | "restockWixItems" | "assertWixUnitsFree"
>;

// Wix has no return object of its own, so a Wix return is Gooper.io's record:
// its returnId is minted here, and the only thing Gooper.io asks of Wix is the
// refund (and, when the item comes back, the restock).
export const wixReturnId = (recordId: string) => `gooper-return:${recordId}`;

type ReturnRecord = {
  id: string;
  shop: string;
  orderId: string;
  idempotencyKey: string;
  refundTiming: string | null;
  restockRequested?: boolean | null;
  refundAttemptedAt?:Date|null;
  approvedRestocking?:string|null;
  approvedShipping?:string|null;
  createdAt: Date;
};

const errorText = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

async function refund(
  api: WixApi,
  record: ReturnRecord,
  items: RequestedItem[],
  amount: Money,
  restock: boolean,
  deps: WixReturnDeps,
  reconcileOnly = false,
) {
  let attempt:Date|undefined;
  const result = await deps.refundWixReturn(
    {
      shop: record.shop,
      orderId: record.orderId,
      items,
      amount,
      restock,
      idempotencyKey: record.idempotencyKey,
      notBefore: record.createdAt,
      approvedRestocking:record.approvedRestocking,
      approvedShipping:record.approvedShipping,
      ...(reconcileOnly ? { reconcileOnly: true } : { beforePayment:async()=>{
        const stamp=new Date();
        const claim=await prisma.agentReturn.updateMany({
          where:{id:record.id,shop:record.shop,refundAttemptedAt:null,refundId:null,
            status:{in:["RETURN_OPEN","RECEIVING","RETRYING"]}},
          data:{refundAttemptedAt:stamp},
        });
        if(claim.count!==1)throw new Error("Check refund status before proceeding.");
        attempt=stamp;
      }}),
    },
    api,
  ).catch(async(error:unknown)=>{
    if(attempt && error instanceof ReturnNotCreatedError)
      await prisma.agentReturn.updateMany({
        where:{id:record.id,shop:record.shop,refundAttemptedAt:attempt,refundId:null},
        data:{refundAttemptedAt:null},
      });
    throw error;
  });
  // A refund Wix says failed, or only partly went through, needs the
  // merchant; only a clean or pending refund counts as submitted.
  const failed = result.status === "FAILED" || result.status === "UNKNOWN";
  return prisma.agentReturn.update({
    where: { id: record.id },
    data: {
      status: failed ? "NEEDS_ATTENTION" : "REFUND_SUBMITTED",
      refundId: result.refundId,
      refundStatus: result.status,
      failureReason: failed
        ? result.status === "FAILED"
          ? "Wix reported the refund as failed."
          : "Wix reported only part of the refund as processed. Check the order in Wix."
        : null,
    },
  });
}

// Called once the AgentReturn row exists and every shared check has passed.
// Immediate refunds go out now, without restocking: the item hasn't shipped
// back yet. On-receipt returns wait for the merchant to mark the item received.
export async function submitWixReturn({
  record,
  items,
  confirmed,
  api,
  deps = wixReturns,
}: {
  record: ReturnRecord;
  items: RequestedItem[];
  confirmed: Money;
  api?: WixApi;
  deps?: WixReturnDeps;
}) {
  const returnId = wixReturnId(record.id);
  await prisma.agentReturn.update({
    where: { id: record.id },
    data: { returnId, status: "RETURN_OPEN", returnStatus: "OPEN" },
  });
  // Only while this request still owns the return: a merchant's Retry may have
  // taken over a stalled one, and what it saved must stand.
  const settle = (data: Prisma.AgentReturnUpdateInput) =>
    prisma.agentReturn.update({ where: { id: record.id, refundId: null, status: "RETURN_OPEN" }, data })
      .catch((error: unknown) => {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") return null;
        throw error;
      });
  const current = () => prisma.agentReturn.findUniqueOrThrow({ where: { id: record.id } });
  try {
    const client = api ?? (await wixApiFor(record.shop));
    // This return's record now counts against the order, so a second
    // confirmation racing for the same units sees it and stops here.
    await deps.assertWixUnitsFree(
      {
        shop: record.shop,
        orderId: record.orderId,
        items,
        idempotencyKey: record.idempotencyKey,
      },
      client,
    );
    if (record.refundTiming === "ON_RECEIPT")
      return (await settle({ status: "AWAITING_ITEM" })) ?? (await current());
    return await refund(client, record, items, confirmed, false, deps);
  } catch (error) {
    // A clear refusal moved no money, so the customer can confirm again.
    // Anything else may have refunded, so the merchant checks first.
    const refused = error instanceof ReturnNotCreatedError;
    const saved = await settle(refused
        ? {
            status: "NOT_SUBMITTED",
            returnId: null,
            returnStatus: null,
            failureReason: errorText(error, "Wix refused the refund."),
          }
        : {
            status: "NEEDS_ATTENTION",
            failureReason: errorText(error, "Unknown Wix refund error."),
          });
    if (!saved) return current();
    if (refused)
      throw refusedReturn(error);
    throw error;
  }
}

// Merchant recovery for a Wix return that needs attention. refundWixReturn
// finds a refund an earlier attempt already made instead of refunding twice.
export async function retryWixReturn(
  record: ReturnRecord & { amount: string; currencyCode: string; itemReceivedAt: Date | null },
  items: RequestedItem[],
  api?: WixApi,
  deps: WixReturnDeps = wixReturns,
) {
  if (record.refundTiming === "ON_RECEIPT" && !record.itemReceivedAt && !record.refundAttemptedAt)
    return prisma.agentReturn.update({
      where: { id: record.id },
      data: { status: "AWAITING_ITEM", returnStatus: "OPEN", failureReason: null },
    });
  const client = api ?? (await wixApiFor(record.shop));
  return refund(
    client,
    record,
    items,
    { amount: record.amount, currencyCode: record.currencyCode },
    record.refundTiming === "ON_RECEIPT" && record.restockRequested === true,
    deps,
    // An uncertain payment can only be reconciled.
    Boolean(record.refundAttemptedAt),
  );
}

// The merchant confirms the item is back. An on-receipt return is refunded and
// restocked together; an already refunded return is only restocked.
export async function receiveWixReturn(
  record: ReturnRecord & { amount: string; currencyCode: string },
  items: RequestedItem[],
  restock: boolean,
  api?: WixApi,
  deps: WixReturnDeps = wixReturns,
) {
  const client = api ?? (await wixApiFor(record.shop));
  if (record.refundTiming === "ON_RECEIPT")
    return refund(
      client,
      record,
      items,
      { amount: record.amount, currencyCode: record.currencyCode },
      restock,
      deps,
    );
  if (restock)
    await deps.restockWixItems(
      { shop: record.shop, orderId: record.orderId, items },
      client,
    );
  return prisma.agentReturn.update({
    where: { id: record.id },
    data: { failureReason: null },
  });
}
