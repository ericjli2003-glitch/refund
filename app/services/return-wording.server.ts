import { ShopperError } from "./shopper-error.server";
import * as z from "zod/v4";

import type { ReturnableOrder } from "./automatic-return.server";
import { normalizeStoreKey } from "./store-platform.server";
import {
  lookupHost,
  looksLikeWebsite,
  normalizeMerchantName,
  resolveMerchant,
} from "./merchant-directory.server";
import { merchantLabel } from "./merchant-label.server";
import {
  editDistance,
  findStore,
  merchantClarificationQuestion,
} from "./merchant-lookup.server";
import type { OrderSelection } from "./return-quote.server";

// Assistants show the customer the arguments of any tool they approve, so the
// tools take the words the customer already used — a store's name, an order
// number, a product title — and this turns them into the Shopify IDs a return
// needs. Every reading that isn't the only one refuses instead of guessing: a
// wrong guess here refunds the wrong thing.

export const returningSchema = z
  .array(
    z.strictObject({
      order: z
        .string()
        .max(60)
        .optional()
        .describe(
          'The order number the customer named, like "#1001". Leave it out when they only named the product.',
        ),
      product: z
        .string()
        .min(1)
        .max(255)
        .describe('The product name, like "Refund Test Product"'),
      quantity: z
        .number()
        .int()
        .positive()
        .max(1000)
        .optional()
        .describe("How many to send back. One by default."),
    }),
  )
  .min(1)
  .max(50);

export type ReturningItem = z.infer<typeof returningSchema>[number];

const plain = (value: string) =>
  value.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
// Customers write an order number with or without its "#".
export const orderKey = (value: string) => plain(value).replace(/^#/, "");

type Candidate = {
  orderId: string;
  orderName: string;
  lineItemId: string;
  title: string;
};

const noise = new Set([
  "my",
  "the",
  "a",
  "an",
  "i",
  "want",
  "to",
  "return",
  "please",
  "me",
  "this",
  "that",
  "those",
  "these",
  "of",
  "pair",
  "bought",
  "send",
  "back",
]);
function words(value: string) {
  return value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[\p{M}\p{Cf}'’]/gu, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    // "a" is an article only before the product's own words: "a mug", but "Vitamin A".
    .filter(
      (w, i, all) =>
        !noise.has(w) || (w === "a" && all.slice(0, i).some((x) => !noise.has(x))),
    )
    .map((w) =>
      w.length > 4 && w.endsWith("ies")
        ? w.slice(0, -3) + "y"
        : w.length > 3 && !/(ss|us|is)$/.test(w)
          ? w.replace(/s$/, "")
          : w,
    );
}

// Only complete words are eligible for a quote. Typo suggestions are discovery
// only and require an explicit choice before a line ID can be used.
export function matchingItems<T extends { title: string }>(
  items: T[],
  query: string,
  suggest = false,
): T[] {
  const exact = items.filter((item) => plain(item.title) === plain(query) || plain(merchantLabel(item.title)) === plain(query));
  if (exact.length) return exact;
  const wanted = words(query);
  if (!wanted.length || wanted.every((w) => w.length < 2)) return [];
  const matches = (item: T, typo: boolean) => {
    const tokens = words(item.title);
    for (const word of wanted) {
      let i = tokens.indexOf(word);
      if (i < 0 && typo && word.length >= 5 && !/\d/.test(word))
        i = tokens.findIndex(
          (t) => !/\d/.test(t) && editDistance(word, t, 1) <= 1,
        );
      if (i === -1) return false;
      tokens.splice(i, 1);
    }
    return true;
  };
  const found = items.filter((item) => matches(item, false));
  return !found.length && suggest
    ? items.filter((item) => matches(item, true))
    : found;
}

// Plain letters only: words() drops marks that change the meaning in some scripts.
// Leaving out Latin accents is fine; using different ones is not.
const latin = (value: string) =>
  value
    .normalize("NFKD")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/([a-z])[\u0300-\u036f]+/gi, "$1");
const sameWords = (a: string, b: string) =>
  (latin(a) === a || latin(b) === b) &&
  !/[^ -~]/.test(latin(a) + latin(b)) &&
  words(a).length > 0 &&
  words(a).join(" ") === words(b).join(" ");

// Said with a quote whose item isn't called what the shopper called it.
export function differentNameNote(
  returning: ReturningItem[] | undefined,
  items: Array<{ title: string }>,
) {
  const asked = (returning ?? []).filter(
    ({ product }) =>
      !items.some(
        ({ title }) =>
          plain(title) === plain(product) ||
          plain(merchantLabel(title)) === plain(product) ||
          sameWords(title, product),
      ),
  );
  return asked.length
    ? `The shopper asked for ${asked.map(({ product }) => `"${merchantLabel(product)}"`).join(", ")}, but this quote is for ${items.map(({ title }) => `"${merchantLabel(title)}"`).join(", ")}. Say so and check it is the right item. `
    : "";
}

export function purchasedItems(orders: ReturnableOrder[]) {
  return orders.flatMap(order => {
    const lines = order.returnInformation.returnableLineItems.nodes;
    const titles = new Map((order.lineItems?.nodes??[]).map(line=>[line.id,line.presentmentTitle]));
    for(const {lineItem} of lines) titles.set(lineItem.id,lineItem.presentmentTitle);
    return [...titles].map(([id,title])=>({id,title,orderId:order.id,orderName:order.name,lineItemId:id}));
  });
}

function candidates(orders: ReturnableOrder[], product:string): Candidate[] {
  return matchingItems(purchasedItems(orders),product);
}

// Two line items can carry the same title on the same order, so say how many
// rather than printing one label twice.
const describe = (entries: Candidate[]) => {
  const counts = new Map<string, number>();
  for (const entry of entries.slice(0, 5)) {
    const label = `${merchantLabel(entry.title)} on order ${merchantLabel(entry.orderName)}`;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return (
    [...counts]
      .map(([label, count]) =>
        count > 1 ? `${label} (${count} items)` : label,
      )
      .join(", ") + (entries.length > 5 ? " and more" : "")
  );
};

// The same product bought more than once, when only one of them can go back now
// and another, still inside the window, can't. A lost reply can make an
// assistant start over, and it must not move on to the other purchase unasked.
export function onlyOneLeft(
  matches: Candidate[],
  orders: ReturnableOrder[],
  inWindow: (order: ReturnableOrder) => boolean = () => true,
) {
  if (new Set(matches.map(({ title }) => plain(title))).size !== 1) return null;
  const recent = matches.filter((match) =>
    orders.some((order) => order.id === match.orderId && inWindow(order)),
  );
  const open = recent.filter((match) =>
    orders.some(
      (order) =>
        order.id === match.orderId &&
        order.returnInformation.returnableLineItems.nodes.some(
          (node) => node.quantity > 0 && node.lineItem.id === match.lineItemId,
        ),
    ),
  );
  const gone = recent.filter((match) => !open.includes(match));
  if (open.length !== 1 || !gone.length) return null;
  const sameOrder = gone.some(({ orderId }) => orderId === open[0].orderId);
  return {
    sameOrder,
    orderId: open[0].orderId,
    gone: `${describe(gone)} can't be returned now, maybe because of an earlier return.`,
    left: `${sameOrder ? "the other " : ""}${describe(open)}`,
  };
}

export function exactConversationMerchant(input: string, name: string) {
  try {
    normalizeStoreKey(input);
    return true;
  } catch {
    /* Try a website or verified business name. */
  }
  try {
    lookupHost(input);
    return true;
  } catch {
    return normalizeMerchantName(input) === normalizeMerchantName(name);
  }
}

export class MerchantUnresolved extends ShopperError {}

export class MerchantSelectionRequired extends Error {
  constructor(
    public detail: Record<string, unknown>,
    question: string,
  ) {
    super(question);
    this.name = "MerchantSelectionRequired";
  }
}

// The store's name, website or store key, as one store's key.
// A name that matches no store, or more than one, stops the request rather
// than picking a store the customer never named.
export async function resolveStore(value: string) {
  const named = value.trim();
  try {
    // Already a store key (myshopify.com domain or Wix site): use it unchanged.
    return normalizeStoreKey(named);
  } catch {
    /* A store's name or website, not its myshopify.com domain. */
  }
  const store = await resolveMerchant(named);
  if (store && exactConversationMerchant(named, store.name)) return store.shop;
  const candidates = await findStore(named, { recordFailure: false });
  if (
    !looksLikeWebsite(named) &&
    candidates.status === "matched" &&
    candidates.merchants.length === 1 &&
    candidates.merchants[0].matchedBy === "name" &&
    plain(candidates.merchants[0].name) === plain(named)
  )
    return candidates.merchants[0].shop;
  if (candidates.merchants.length) {
    const question =
      "question" in candidates
        ? candidates.question
        : merchantClarificationQuestion(candidates.merchants);
    throw new MerchantSelectionRequired(
      {
        ...candidates,
        status:
          candidates.merchants.length === 1
            ? "confirm_merchant"
            : "multiple_matches",
        selectionRequired: true,
        question,
        nextStep:
          "Ask this question and wait for an answer before using the confirmed store. No orders were looked up.",
      },
      question,
    );
  }
  throw new MerchantUnresolved(
    "I couldn’t find that store in Gooper.io’s directory. Use find_store with the supplied name or website and stop if no match is found.",
  );
}

// The customer's own returnable orders decide what each product name means, so
// a title they never bought, a title on two items, or a product from an order
// they didn't name all stop here.
export function resolveReturning(
  returning: ReturningItem[],
  orders: ReturnableOrder[],
  inWindow: (order: ReturnableOrder) => boolean = () => true,
): OrderSelection[] {
  const chosen = new Map<string, Map<string, number>>();
  for (const entry of returning) {
    const product = entry.product.trim();
    if (!product)
      throw new ShopperError("Name the product the customer is sending back.");
    const named = entry.order?.trim();
    let searched = orders;
    if (named) {
      const wanted = orderKey(named);
      searched = orders.filter((order) => orderKey(order.name) === wanted);
      if (!searched.length)
        throw new ShopperError(
          `This customer has no returnable order ${merchantLabel(named)} at this store. Check return status and the return window. Never substitute another order.`,
        );
    }
    // Shopify sent only the first 50 lines, so a name could fit an unseen item.
    if (searched.some((order) => order.lineItems?.pageInfo?.hasNextPage))
      throw new ShopperError(
        "One of these orders has too many items to search by name. Ask which order the item is from, or take the item they pick from find_returnable_items and pass it as orders with items.",
      );
    let matches = candidates(searched, product);
    // The same product bought more than once: only purchases that can still go
    // back are choices. Different names never narrow here.
    if (
      matches.length > 1 &&
      new Set(matches.map((match) => plain(match.title))).size === 1
    ) {
      const open = matches.filter((match) =>
        searched.some(
          (order) =>
            order.id === match.orderId &&
            inWindow(order) &&
            order.returnInformation.returnableLineItems.nodes.some(
              (node) =>
                node.quantity > 0 && node.lineItem.id === match.lineItemId,
            ),
        ),
      );
      if (!open.length)
        throw new ShopperError("None of those purchases can be returned now. Check return status or ask the store.");
      const only = onlyOneLeft(matches, searched, inWindow);
      // On one order its number can't tell the two apart, so it is no answer.
      if (only && (!named || only.sameOrder))
        throw new ShopperError(
          `${only.gone} Check return status. Ask the customer whether they want to return ${only.left}. If they do, ${only.sameOrder ? "take it from find_returnable_items and pass it as orders with items" : "quote it with that order number"}. Never assume they do.`,
        );
      matches = open;
    }
    if (!matches.length) {
      throw new ShopperError(
        named
          ? "That item is not returnable on this order. Check return status for an existing return. Never substitute another order."
          : `Nothing called "${merchantLabel(product)}" is returnable for this customer at this store. Use find_returnable_items to see what is.`,
      );
    }
    if (matches.length > 1)
      throw new ShopperError(
        `More than one returnable item matches "${merchantLabel(product)}": ${describe(matches)}. Ask the customer which one they mean; if their words can't tell the items apart, take the one they pick from find_returnable_items and pass it as orders with items.`,
      );
    const [match] = matches;
    if(!searched.some(o=>o.id===match.orderId && o.returnInformation.returnableLineItems.nodes.some(n=>n.quantity>0 && n.lineItem.id===match.lineItemId)))
      throw new ShopperError("That item is not returnable. Check return status or ask the store. Never substitute another product.");
    const items = chosen.get(match.orderId) ?? new Map<string, number>();
    if (items.has(match.lineItemId))
      throw new ShopperError(
        `"${merchantLabel(match.title)}" on order ${merchantLabel(match.orderName)} is listed twice. List it once, with the total quantity.`,
      );
    items.set(match.lineItemId, entry.quantity ?? 1);
    chosen.set(match.orderId, items);
  }
  return [...chosen].map(([orderId, items]) => ({
    orderId,
    items: [...items].map(([lineItemId, quantity]) => ({
      lineItemId,
      quantity,
    })),
  }));
}

// Shopper-facing selection only. This never authorizes or submits a return.
export function purchaseFollowUp(
  orders: Array<{
    orderName: string;
    processedAt: string;
    items: Array<{ title: string }>;
  }>,
  query?: string,
) {
  const items = orders.flatMap((order) =>
    order.items.map(({ title }) => ({
      title: merchantLabel(title),
      orderName: merchantLabel(order.orderName),
      processedAt: order.processedAt,
    })),
  );
  const normalized = normalizeMerchantName(query ?? "");
  const exact =
    Boolean(normalized) &&
    items.length === 1 &&
    (plain(items[0].title) === plain(query ?? "") ||
      sameWords(items[0].title, query ?? ""));
  if (!items.length)
    return {
      selectionRequired: false,
      question: normalized
        ? "I couldn't find a returnable item matching that. What item did you want to return?"
        : null,
      nextStep:
        "Do not quote or submit a return without a matching eligible purchase.",
    };
  if (exact)
    return {
      selectionRequired: false,
      question: null,
      nextStep:
        "The shopper named this matching item. Continue to a quote, not submission.",
    };
  if (items.length === 1)
    return {
      selectionRequired: true,
      question: `I found ${items[0].title} on order ${items[0].orderName}. Is that what you wanted to return?`,
      nextStep: "Ask the question and wait before preparing a quote.",
    };
  const choices = items
    .slice(0, 5)
    .map(({ title, orderName }) => `${title} (order ${orderName})`);
  return {
    selectionRequired: true,
    question: `I found ${choices.join("; ")}${items.length > choices.length ? " and other eligible items" : ""}. Which would you like to return?`,
    nextStep:
      "Ask which purchase or purchases they meant. Mention order numbers when helpful; do not guess or quote before the shopper chooses.",
  };
}
