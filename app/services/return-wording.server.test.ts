import assert from "node:assert/strict";
import test from "node:test";

import type { ReturnableOrder } from "./automatic-return.server";
import { merchantLabel } from "./merchant-label.server";
import {
  differentNameNote,
  purchaseFollowUp,
  resolveReturning,
} from "./return-wording.server";

const money = { amount: "14.00", currencyCode: "CAD" };
const order = (
  id: string,
  name: string,
  items: Array<[string, string]>,
): ReturnableOrder => ({
  id: `gid://shopify/Order/${id}`,
  name,
  processedAt: "2026-09-01T00:00:00Z",
  returnInformation: {
    nonReturnableSummary: null,
    returnableLineItems: {
      nodes: items.map(([lineItemId, title]) => ({
        quantity: 2,
        lineItem: {
          id: `gid://shopify/LineItem/${lineItemId}`,
          presentmentTitle: title,
          currentTotalPrice: money,
        },
      })),
    },
  },
});

const ORDERS = [
  order("1", "#1001", [["11", "Refund Test Product"]]),
  order("2", "#1002", [["21", "Blue Mug"]]),
  order("3", "#1003", [
    ["31", "Twin Candle"],
    ["32", "Twin Candle"],
  ]),
];

test("a product name and order number become the customer's own Shopify IDs", () => {
  assert.deepEqual(
    resolveReturning(
      [{ order: "#1001", product: "refund test product", quantity: 2 }],
      ORDERS,
    ),
    [
      {
        orderId: "gid://shopify/Order/1",
        items: [{ lineItemId: "gid://shopify/LineItem/11", quantity: 2 }],
      },
    ],
  );
  // Without an order number, the only order holding that product is used, and
  // one is the default quantity.
  assert.deepEqual(resolveReturning([{ product: "Blue Mug" }], ORDERS), [
    {
      orderId: "gid://shopify/Order/2",
      items: [{ lineItemId: "gid://shopify/LineItem/21", quantity: 1 }],
    },
  ]);
  // Items from several orders are one basket, grouped by order.
  assert.deepEqual(
    resolveReturning(
      [{ product: "Blue Mug" }, { order: "1001", product: "Refund Test Product" }],
      ORDERS,
    ),
    [
      {
        orderId: "gid://shopify/Order/2",
        items: [{ lineItemId: "gid://shopify/LineItem/21", quantity: 1 }],
      },
      {
        orderId: "gid://shopify/Order/1",
        items: [{ lineItemId: "gid://shopify/LineItem/11", quantity: 1 }],
      },
    ],
  );
});

test("a product title on two line items is refused rather than guessed", () => {
  assert.throws(
    () => resolveReturning([{ product: "Twin Candle" }], ORDERS),
    /More than one returnable item matches "Twin Candle"/,
  );
  // Naming the order doesn't help when both items are on it.
  assert.throws(
    () => resolveReturning([{ order: "#1003", product: "Twin Candle" }], ORDERS),
    /More than one returnable item matches/,
  );
});

test("an order number that isn't the customer's is refused", () => {
  assert.throws(
    () =>
      resolveReturning(
        [{ order: "#9999", product: "Refund Test Product" }],
        ORDERS,
      ),
    /no returnable order #9999 at this store/,
  );
});

test("a product from a different order is refused, without suggesting a replacement", () => {
  assert.throws(
    () => resolveReturning([{ order: "#1001", product: "Blue Mug" }], ORDERS),
    /Never substitute another order/,
  );
  assert.throws(
    () => resolveReturning([{ product: "Nothing Like This" }], ORDERS),
    /Nothing called "Nothing Like This" is returnable/,
  );
});

test("the same item listed twice is refused rather than silently merged", () => {
  assert.throws(
    () =>
      resolveReturning(
        [{ product: "Blue Mug" }, { order: "#1002", product: "blue mug" }],
        ORDERS,
      ),
    /listed twice/,
  );
});

test("purchase follow-up confirms one unnamed item and shows choices for multiple purchases", () => {
  const skis = { orderName: "#1019", processedAt: "2026-12-06", items: [{ title: "Ski Wax" }] };
  const boots = { orderName: "#1020", processedAt: "2026-12-07", items: [{ title: "Ski Boots" }] };
  assert.match(purchaseFollowUp([skis]).question ?? "", /Ski Wax on order #1019.*Is that/);
  assert.match(purchaseFollowUp([skis], "wax").question ?? "", /Is that what/);
  assert.match(purchaseFollowUp([skis, boots]).question ?? "", /Ski Wax.*1019.*Ski Boots.*1020.*Which/);
  assert.equal(purchaseFollowUp([skis], "Ski Wax").selectionRequired, false);
  assert.equal(purchaseFollowUp([], "Keyboard").selectionRequired, false);
  assert.match(purchaseFollowUp([], "Keyboard").nextStep, /Do not quote or submit/);
});

test("selection uses whole words and never quotes a typo or a fragment",()=>{
  const orders=[order("9","GP-1001",[["1","Ski Wax"],["2","LED String Lights"],["3","Café Mug"],["4","Ceramic Teapot"]])];
  for(const product of ["x","tea","ring","ligths"])assert.throws(()=>resolveReturning([{product}],orders));
  for(const product of ["my ski wax","wax   ski","mugs, cafe","string light"])assert.equal(resolveReturning([{product,order:"GP-1001"}],orders).length,1);
});

test("published product names round-trip",()=>{
  const lines=order("4","#4",[["61","A.Co Set"]]);
  assert.equal(resolveReturning([{product:"A.Co Set"}],[lines])[0].items[0].lineItemId,"gid://shopify/LineItem/61");
});

test("purchase selection uses the complete list",()=>{
  const lines=order("5","#5",[["21","Copper Pan Set"]]);
  lines.lineItems={nodes:[{id:"other",presentmentTitle:"Copper Pan"}]};
  assert.throws(()=>resolveReturning([{product:"Copper Pan"}],[lines]),/not returnable/);
  assert.equal(purchaseFollowUp([{orderName:"#5",processedAt:"today",items:[{title:"Copper Pan Set"}]}],"Copper Pan").selectionRequired,true);
});

test("repeat purchases respect the selected order and the store window", () => {
  const older = order("7", "#1007", [["77", "Blue Mug"]]);
  const pair = [older, ORDERS[1]];
  const item = [{ product: "Blue Mug" }];
  assert.equal(
    resolveReturning(item, pair, (o) => o !== older)[0].orderId,
    ORDERS[1].id,
  );
  assert.throws(
    () => resolveReturning(item, pair, () => false),
    /None of those purchases/,
  );
  assert.throws(() => resolveReturning(item, pair), /More than one/);
  older.lineItems = { nodes: [], pageInfo: { hasNextPage: true } };
  assert.throws(() => resolveReturning(item, pair), /too many items/);
  assert.equal(
    resolveReturning([{ ...item[0], order: "1002" }], pair)[0].orderId,
    ORDERS[1].id,
  );
});

test("a displayed title round trips even with a space at the length limit", () => {
  const full = "A".repeat(79) + " Shirt";
  const shown = merchantLabel(full);
  const target = order("8", "#1008", [["88", full]]);
  assert.equal(shown, merchantLabel(shown));
  assert.equal(
    resolveReturning([{ product: shown }], [target])[0].orderId,
    target.id,
  );
});

test("quote names allow omitted accents and displayed title length", () => {
  assert.equal(
    differentNameNote([{ product: "Cafe" }], [{ title: "Café" }]),
    "",
  );
  assert.ok(differentNameNote([{ product: "Cafè" }], [{ title: "Café" }]));
  const title = "Pattern ".repeat(15) + "Tee";
  assert.equal(
    differentNameNote([{ product: merchantLabel(title) }], [{ title }]),
    "",
  );
  assert.ok(differentNameNote([{ product: "Lamp" }], [{ title: "Lamp Blue" }]));
});
