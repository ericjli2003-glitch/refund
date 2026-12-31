import { ShopperError } from "./shopper-error.server";
import {historyOwner} from "./return-draft.server";
import { carrierUrl } from "./carrier-url.server";
import * as z from "zod/v4";
import prisma from "../db.server";
import {
  adminData,
  adminFor,
  type AdminGraphql,
} from "./automatic-return.server";
import type { CustomerContext } from "./return-draft.server";
import { isWixStore } from "./store-platform.server";

type UserError = { field?: string[]; message: string };

type Delivery = {
  id: string;
  deliverable: {
    label?: { publicFileUrl: string | null } | null;
    tracking?: {
      number: string | null;
      url: string | null;
      carrierName: string | null;
    } | null;
  } | null;
};

export type ReturnShipping = {
  agentReturnId: string;
  labelUrl: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
  carrierName: string | null;
  canAddTracking: boolean;
  shippingUnavailable?: boolean;
  labelPending?: boolean;
  automaticLabelStatus?: string;
};

// Returns the customer can still ship: approved, and not yet received.
export const SHIPPABLE = [
  "RETURN_OPEN",
  "AWAITING_ITEM",
  "REFUND_SUBMITTED",
  "REFUND_RECORDED",
];

// Labels and tracking live on the return's reverse deliveries in Shopify,
// whether the merchant created a label there or the customer added tracking.
const SHIPPING_QUERY = `#graphql
  query ReturnShipping($returnId: ID!) {
    return(id: $returnId) {
      status
      reverseFulfillmentOrders(first: 10) {
        nodes {
          id
          reverseDeliveries(first: 10) {
            nodes {
              id
              deliverable {
                ... on ReverseDeliveryShippingDeliverable {
                  label { publicFileUrl }
                  tracking { number url carrierName }
                }
              }
            }
          }
        }
      }
    }
  }
`;

// Shopify emails delivery instructions by default. The customer is entering
// their own tracking here, so no email is sent.
const CREATE_TRACKING_MUTATION = `#graphql
  mutation CreateReturnTracking(
    $reverseFulfillmentOrderId: ID!
    $trackingInput: ReverseDeliveryTrackingInput!
  ) {
    reverseDeliveryCreateWithShipping(
      reverseFulfillmentOrderId: $reverseFulfillmentOrderId
      reverseDeliveryLineItems: []
      trackingInput: $trackingInput
      notifyCustomer: false
    ) {
      reverseDelivery { id }
      userErrors { field message }
    }
  }
`;

const UPDATE_TRACKING_MUTATION = `#graphql
  mutation UpdateReturnTracking(
    $reverseDeliveryId: ID!
    $trackingInput: ReverseDeliveryTrackingInput!
  ) {
    reverseDeliveryShippingUpdate(
      reverseDeliveryId: $reverseDeliveryId
      trackingInput: $trackingInput
      notifyCustomer: false
    ) {
      reverseDelivery { id }
      userErrors { field message }
    }
  }
`;

export async function readShipping(admin: AdminGraphql, returnId: string) {
  const { return: found } = await adminData<{
    return: {
      status: string;
      reverseFulfillmentOrders: {
        nodes: Array<{ id: string; reverseDeliveries: { nodes: Delivery[] } }>;
      };
    } | null;
  }>(
    admin,
    SHIPPING_QUERY,
    { returnId },
    "Shopify could not read this return's shipping.",
  );
  if (!found) throw new ShopperError("Shopify could not find this return.");
  const orders = found.reverseFulfillmentOrders.nodes;
  if (
    orders.length > 1 ||
    orders.some((o) => o.reverseDeliveries.nodes.length > 1)
  )
    throw new ShopperError(
      "Multiple shipments require the store to update tracking.",
    );
  return {
    status: found.status,
    reverseFulfillmentOrderId: orders[0]?.id ?? null,
    delivery:
      orders.flatMap((order) => order.reverseDeliveries.nodes)[0] ?? null,
  };
}

function labelUrl(value?: string | null) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      (url.hostname.endsWith(".shopify.com") ||
        url.hostname.endsWith(".shopifycdn.com"))
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function describeShipping(
  agentReturnId: string,
  shipping: Awaited<ReturnType<typeof readShipping>>,
  owner?: {
    trackingDeliveryId?: string | null;
    trackingNumber?: string | null;
  },
): ReturnShipping {
  const deliverable = shipping.delivery?.deliverable;
  const trackingNumber = deliverable?.tracking?.number || null;
  return {
    agentReturnId,
    labelUrl: labelUrl(deliverable?.label?.publicFileUrl),
    trackingNumber,
    trackingUrl: carrierUrl(deliverable?.tracking?.url),
    carrierName: deliverable?.tracking?.carrierName || null,
    canAddTracking:
      Boolean(shipping.reverseFulfillmentOrderId) &&
      ((!trackingNumber && !deliverable?.label) ||
        (!deliverable?.label &&
          !!owner?.trackingDeliveryId &&
          owner.trackingDeliveryId === shipping.delivery?.id &&
          owner.trackingNumber === trackingNumber)),
  };
}

// A failed lookup is explicit. Shipping details
// never block the rest of the customer's return status.
export async function returnShippingFor(
  context: CustomerContext,
  admin?: AdminGraphql,
  restrictTo?: string[],
):Promise<ReturnShipping[]> {
  const records = await prisma.agentReturn.findMany({
    where: {
      ...historyOwner(context),
      ...(restrictTo ? { id: { in: restrictTo } } : {}),
      returnId: { not: null },
      itemReceivedAt: null,
      status: { in: SHIPPABLE },
    },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: {
      id: true,
      returnId: true,
      postageJob: { select: { status: true } },
      postage: { select: { state: true } },
      trackingDeliveryId: true,
      trackingNumber: true,
      trackingUrl: true,
    },
  });
  if (!records.length) return [];
  // Wix sends no return labels; the customer's own tracking is on the record.
  if (isWixStore(context.shop))
    return records.map((record) => ({
      agentReturnId: record.id,
      labelUrl: null,
      trackingNumber: record.trackingNumber,
      trackingUrl: carrierUrl(record.trackingUrl),
      carrierName: null,
      canAddTracking: true,
    }));
  const client = admin ?? (await adminFor(context.shop).catch(() => null));
  // Match the history page and bound concurrent Admin API reads.
  const shipping: ReturnShipping[] = [];
  for (let offset = 0; offset < records.length; offset += 3) {
    const batch = await Promise.all(
      records.slice(offset, offset + 3).map(async (record) => {
        try {
          if (!client) throw new Error("Unavailable");
          const result = describeShipping(
            record.id,
            await readShipping(client, record.returnId!),
            record,
          );
          if (record.postageJob) {
            const state=record.postageJob.status;
            const pending=["QUEUED","RUNNING"].includes(state);
            return { ...result, automaticLabelStatus:state,
              labelPending:pending && !result.labelUrl,
              canAddTracking:state==="UNAVAILABLE" && !record.postage && result.canAddTracking };
          }
          if (record.postage) {
            result.canAddTracking = false;
            if (!result.labelUrl && record.postage.state !== "SENT")
              return { ...result, labelPending: true };
          }
          return result;
        } catch {
          return {
            agentReturnId: record.id,
            labelUrl: null,
            trackingNumber: null,
            trackingUrl: null,
            carrierName: null,
            canAddTracking: false,
            shippingUnavailable: true,
          };
        }
      }),
    );
    shipping.push(...batch);
  }
  return shipping;
}

export const trackingInputSchema = z.strictObject({
  agentReturnId: z.string().min(1).max(64),
  trackingNumber: z
    .string()
    .trim()
    .regex(
      /^[A-Za-z0-9][A-Za-z0-9 -]{3,39}$/,
      "Enter the carrier's tracking number.",
    ),
  trackingUrl: z
    .string()
    .trim()
    .max(500)
    .url()
    .refine(
      (value) => Boolean(carrierUrl(value)),
      "Use the carrier’s official HTTPS tracking link or omit the link.",
    )
    .optional(),
});

// Customers who ship the item themselves record its tracking on their own
// return. Tracking from a store-provided label is never overwritten.
export async function addReturnTracking(
  context: CustomerContext,
  input: unknown,
  admin?: AdminGraphql,
) {
  const parsed = trackingInputSchema.safeParse(input);
  if (!parsed.success)
    throw new ShopperError(
      "Check the tracking number. For the link, use the carrier's official HTTPS tracking page or leave it out.",
    );
  const { agentReturnId, trackingNumber, trackingUrl } = parsed.data;
  const record = await prisma.agentReturn.findFirst({
    // The same returns check_return_status shows for this connection.
    where: { ...historyOwner(context), id: agentReturnId },
  });
  if (
    !record?.returnId ||
    record.itemReceivedAt ||
    !SHIPPABLE.includes(record.status)
  )
    throw new ShopperError(
      "Tracking can only be added to your own approved return before the store receives it.",
    );
  const scope = {
    id: record.id,
    shop: context.shop,
    customerSubjectHash: record.customerSubjectHash,
    itemReceivedAt: null,
    status: { in: SHIPPABLE },
    returnId: record.returnId,
  };
  if (isWixStore(context.shop)) {
    const saved = await prisma.agentReturn.update({
      where: { ...scope, trackingNumber: record.trackingNumber },
      data: { trackingNumber, trackingUrl: trackingUrl ?? null },
    });
    return {
      agentReturnId: saved.id,
      labelUrl: null,
      trackingNumber: saved.trackingNumber,
      trackingUrl: carrierUrl(saved.trackingUrl),
      carrierName: null,
      canAddTracking: true,
    };
  }
  const client = admin ?? (await adminFor(context.shop));
  const pendingAt = new Date();
  const claimed = await prisma.agentReturn.updateMany({
    where: {
      ...scope,
      postage: null,
      NOT: { postageJob: { is: { status: { in: ["QUEUED","RUNNING","UNCONFIRMED"] } } } },
      trackingNumber: record.trackingNumber,
      OR: [
        { trackingPendingAt: null },
        { trackingPendingAt: { lt: new Date(Date.now() - 120000) } },
      ],
    },
    data: { trackingPendingAt: pendingAt },
  });
  if (!claimed.count)
    throw new ShopperError(
      "Tracking changed or is being updated. Check the return status before retrying.",
    );
  try {
    // A tracking claim can have waited behind an uncommitted purchase.
    // Recheck after acquiring the claim, with a fresh database snapshot.
    if (await prisma.returnPostage.findUnique({
      where: { returnKey: record.id }, select: { state: true },
    })) throw new ShopperError("The store is preparing this shipment. Check its label before adding tracking.");
    const shipping = await readShipping(client, record.returnId);
    const current = describeShipping(record.id, shipping, record);
    if (!current.canAddTracking)
      throw new ShopperError(
        "This return already has tracking or a label from the store, or is not ready for shipping.",
      );
    if (
      current.trackingNumber === trackingNumber &&
      (!trackingUrl || current.trackingUrl === trackingUrl)
    )
      return current;
    const trackingInput = {
      number: trackingNumber,
      ...(trackingUrl ? { url: trackingUrl } : {}),
    };
    let errors: UserError[];
    let delivery: { id: string } | null;
    if (shipping.delivery) {
      ({
        reverseDeliveryShippingUpdate: {
          reverseDelivery: delivery,
          userErrors: errors,
        },
      } = await adminData<{
        reverseDeliveryShippingUpdate: {
          reverseDelivery: { id: string } | null;
          userErrors: UserError[];
        };
      }>(
        client,
        UPDATE_TRACKING_MUTATION,
        { reverseDeliveryId: shipping.delivery.id, trackingInput },
        "Shopify could not save the tracking number.",
      ));
    } else if (shipping.reverseFulfillmentOrderId) {
      ({
        reverseDeliveryCreateWithShipping: {
          reverseDelivery: delivery,
          userErrors: errors,
        },
      } = await adminData<{
        reverseDeliveryCreateWithShipping: {
          reverseDelivery: { id: string } | null;
          userErrors: UserError[];
        };
      }>(
        client,
        CREATE_TRACKING_MUTATION,
        {
          reverseFulfillmentOrderId: shipping.reverseFulfillmentOrderId,
          trackingInput,
        },
        "Shopify could not save the tracking number.",
      ));
    } else {
      throw new ShopperError(
        "The store hasn't prepared this return for shipping yet. Try again later or contact the store.",
      );
    }
    if (errors.length)
      throw new ShopperError(
        "The store's system didn't accept that tracking number. Check it with the shopper, or suggest contacting the store.",
      );
    if (!delivery?.id)
      throw new ShopperError(
        "Tracking status is uncertain. Check return status before retrying.",
      );
    const saved = await prisma.agentReturn.updateMany({
      where: { ...scope, trackingPendingAt: pendingAt },
      data: {
        trackingDeliveryId: delivery.id,
        trackingNumber,
        trackingUrl: trackingUrl ?? null,
      },
    });
    if (!saved.count)
      throw new ShopperError(
        "Tracking changed. Check with the store before retrying.",
      );
    return describeShipping(
      record.id,
      await readShipping(client, record.returnId),
      { trackingNumber, trackingDeliveryId: delivery.id },
    );
  } finally {
    await prisma.agentReturn.updateMany({
      where: {
        id: record.id,
        shop: context.shop,
        customerSubjectHash: record.customerSubjectHash,
        trackingPendingAt: pendingAt,
      },
      data: { trackingPendingAt: null },
    });
  }
}
