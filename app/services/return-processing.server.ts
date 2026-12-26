import prisma from "../db.server";
import type { RequestedItem } from "./return-guards.server";

// Shapes of the fields this module reads from the Shopify return query.
export type ReturnLineItemNode = {
  id: string;
  quantity: number;
  fulfillmentLineItem: { id?: string; lineItem: { id: string } } | null;
};

export type ReverseFulfillmentLineItemNode = {
  id: string;
  totalQuantity: number;
  fulfillmentLineItem: { id?: string; lineItem: { id: string } } | null;
};

export type ReturnDisposition = {
  reverseFulfillmentOrderLineItemId: string;
  quantity: number;
  // Shopify requires a location only for RESTOCKED.
  locationId?: string;
  dispositionType: "RESTOCKED" | "NOT_RESTOCKED";
};

export type ReturnProcessLineItem = {
  id: string;
  quantity: number;
  dispositions: ReturnDisposition[];
};

/**
 * Resolve where returned inventory is restocked.
 *
 * Order of resolution, as decided in docs/PROJECT_STATE.md:
 *   1. The merchant's configured override, when set.
 *   2. The location that fulfilled the order.
 *
 * Returns null when neither resolves. The caller then processes the return
 * without a restock rather than failing it, so a missing location never
 * strands a customer mid-refund.
 */
export async function resolveRestockLocation(
  shop: string,
  fulfillmentLocationIds: Array<string | null | undefined>,
): Promise<string | null> {
  const policy = await prisma.storePolicy.findUnique({ where: { shop } });
  if (policy?.returnLocationId) return policy.returnLocationId;
  const fulfilled = fulfillmentLocationIds.filter(
    (id): id is string => typeof id === "string" && id.length > 0,
  );
  // Multiple fulfillment locations have no single correct answer; the merchant
  // must set the override for that store rather than have one picked for them.
  const unique = new Set(fulfilled);
  return unique.size === 1 ? fulfilled[0] : null;
}

/**
 * Map the customer's requested items onto returnProcess line items.
 *
 * Requested items are keyed by order line item id. The return and its reverse
 * fulfillment orders key off the same fulfillment line item, which is what
 * makes the two sides joinable.
 *
 * With no location, line items get no disposition unless `unlocatedDisposition`
 * asks for one: a refund before receipt leaves the items undisposed, while
 * receiving them without a restock location records them as not restocked.
 */
export function buildReturnProcessLineItems({
  items,
  returnLineItems,
  reverseFulfillmentLineItems,
  locationId,
  unlocatedDisposition,
}: {
  items: RequestedItem[];
  returnLineItems: ReturnLineItemNode[];
  reverseFulfillmentLineItems: ReverseFulfillmentLineItemNode[];
  locationId: string | null;
  unlocatedDisposition?: "NOT_RESTOCKED";
}): ReturnProcessLineItem[] {
  const remaining = new Map(
    reverseFulfillmentLineItems.map((node) => [node.id, node.totalQuantity]),
  );
  const dispositionType = locationId ? "RESTOCKED" : unlocatedDisposition;
  const allocated = new Set<string>();
  return items.flatMap((item) => {
    const lines: ReturnProcessLineItem[] = [];
    let needed = item.quantity;
    let incomplete = false;
    for (const line of returnLineItems) {
      if (!needed) break;
      const fulfillment = line.fulfillmentLineItem;
      if (fulfillment?.lineItem.id !== item.lineItemId || allocated.has(line.id)) continue;
      allocated.add(line.id);
      if (!Number.isInteger(line.quantity) || line.quantity <= 0) continue;
      const quantity = Math.min(needed, line.quantity);
      needed -= quantity;
      const dispositions: ReturnDisposition[] = [];
      lines.push({ id: line.id, quantity, dispositions });
      if (!dispositionType) continue;

      let outstanding = quantity;
      for (const candidate of reverseFulfillmentLineItems) {
        if (!outstanding) break;
        const reverse = candidate.fulfillmentLineItem;
        if (reverse?.lineItem.id !== item.lineItemId || reverse.id !== fulfillment.id) continue;
        const available = remaining.get(candidate.id) ?? 0;
        if (available <= 0) continue;
        const count = Math.min(available, outstanding);
        remaining.set(candidate.id, available - count);
        outstanding -= count;
        dispositions.push({
          reverseFulfillmentOrderLineItemId: candidate.id,
          quantity: count,
          ...(locationId ? { locationId } : {}),
          dispositionType,
        });
      }
      if (outstanding) incomplete = true;
    }
    if (needed)
      throw new Error(lines.length
        ? "Shopify approved a smaller quantity than the customer confirmed. No refund was issued."
        : "Shopify's approved return does not cover every confirmed item. No refund was issued.");
    // Do not silently restock a fraction of an order line.
    if (incomplete) for (const line of lines) line.dispositions = [];
    return lines;
  });
}
