import assert from "node:assert/strict";
import test from "node:test";
import { parseSetup, setupPrompt } from "../merchant-interview";
import {
  address,
  shipmentRequest,
  printable,
  easyPost,
  trustedDocument,
  type Shipment,
} from "./easypost.server";

function parcel(country = "CA") {
  const f = new FormData();
  for (const [k, v] of Object.entries({
    name: "Sample Sender",
    street1: "123 Main",
    city: "Toronto",
    country,
    state: "ON",
    zip: "M5V 1A1",
    phone: "+14165550111",
    length: "12",
    width: "6",
    height: "3",
    weight: "36",
    ordinary: "yes",
  }))
    f.set(k, v);
  return f;
}
test("prepaid domestic labels point from shopper to receiving desk without a second address swap", () => {
  const f = parcel();
  const dest = { ...address(f), name: "Warehouse" };
  const result = shipmentRequest(f, dest);
  assert.equal(result.to_address.name, "Warehouse");
  assert.equal(result.from_address.name, "Sample Sender");
  assert.equal(result.options.label_format, "PDF");
  assert.ok(!("is_return" in result || "customs_info" in result));
  f.delete("ordinary");
  assert.throws(() => shipmentRequest(f, dest));
});
test("international customs requires a signed declaration and accurate line totals including for special domestic routes", () => {
  const f = parcel("GB");
  const dest = address(parcel());
  assert.throws(() => shipmentRequest(f, dest), /signer/);
  f.set("signer", "Authorized Person");
  f.set("certify", "yes");
  assert.throws(() => shipmentRequest(f, dest), /customs line/);
  for (const desc of ["Cotton shirt", "Linen shirt"]) {
    for (const [k, v] of Object.entries({
      description: desc,
      quantity: "2",
      value: "42",
      itemWeight: "11",
      origin_country: "IT",
      hs_tariff_number: "610910",
    }))
      f.append(k, v);
  }
  const result = shipmentRequest(f, dest);
  assert.ok("customs_info" in result);
  assert.equal(result.customs_info.contents_type, "returned_goods");
  assert.equal(result.customs_info.customs_items[1].weight, 11);
  assert.equal(result.customs_info.customs_items[0].value, 42);
  assert.ok(!result.customs_info.eel_pfc);
  f.set("weight", "14");
  assert.throws(() => shipmentRequest(f, dest), /weigh/);
  f.set("country", "CA");
  f.set("customs", "yes");
  f.delete("certify");
  assert.throws(() => shipmentRequest(f, dest), /declaration/);
});
test("only printable EasyPost documents can be offered", () => {
  const s: Shipment = {
    id: "shp_test",
    mode: "test",
    rates: [],
    tracking_code: "TEST123",
    postage_label: {
      label_url:
        "https://easypost-files.s3.us-west-2.amazonaws.com/files/test.pdf",
    },
  };
  assert.equal(printable(s).tracking, "TEST123");
  assert.throws(() => printable({ ...s, refund_status: "submitted" }));
  for (const url of [
    "https://easypost-files.s3.amazonaws.com.evil.test/foo",
    "http://files.easypost.com/test",
    "https://user:pw@files.easypost.com/",
  ])
    assert.equal(trustedDocument(url), null);
});
test("provider errors and credentials stay out of UI and redirects are blocked", async () => {
  const api = easyPost("private", async (url, options) => {
    assert.equal(url, "https://api.easypost.com/v2/shipments/shp_one");
    assert.equal(options?.redirect, "error");
    assert.equal(
      (options?.headers as Record<string, string>).Authorization,
      "Basic " + Buffer.from("private:").toString("base64"),
    );
    return new Response("sensitive address", { status: 500 });
  });
  await assert.rejects(api.read("shp_one"), /Could not verify EasyPost/);
});
const c = {
  shop: "demo.myshopify.com",
  currency: "CAD",
  listed: false,
  maxDays: 59,
  days: "20",
  limit: "100",
  timing: "ON_RECEIPT",
  shipping: "4.50",
  restocking: "5",
};
test("setup preserves shorter policies and respects each store’s actual limit", () => {
  const p = setupPrompt(c);
  assert.match(p, /currently hidden/);
  const raw = p.split("\n").at(-1)!;
  assert.equal(parseSetup(raw, c)?.days, 20);
  assert.equal(parseSetup(raw.replace('"days":20', '"days":90'), c), null);
  assert.equal(
    parseSetup(raw.replace('"days":20', '"days":90'), { ...c, maxDays: 365 })
      ?.days,
    90,
  );
});
test("an assistant draft must match the shop, currency, supported amounts and allowed settings", () => {
  const raw = JSON.parse(setupPrompt(c).split("\n").at(-1)!);
  for (const change of [
    { shop: "other.myshopify.com" },
    { currency: "USD" },
    { automaticRefundsEnabled: true },
    { confirmRules: true },
    { apiKey: "x" },
    { days: -1 },
    { limit: 1.001 },
    { shipping: 1500 },
    { restocking: 101 },
    { timing: "NOW" },
  ])
    assert.equal(parseSetup(JSON.stringify({ ...raw, ...change }), c), null);
});
