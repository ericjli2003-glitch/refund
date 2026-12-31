import * as z from "zod/v4";
import { Prisma } from "@prisma/client";
import {
  addressSchema,
  requirePostage,
  shipmentRequest,
  type PostageRate,
} from "./easypost.server";
import { adminData, type AdminGraphql } from "./shopify-admin.server";
import type { AppPlan } from "./app-plan.server";

export function planIncludesLabels(plan: AppPlan | null) {
  const names = (process.env.GOOPER_POSTAGE_PLANS || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  return (
    !!plan &&
    names.includes(plan.name) &&
    !plan.test &&
    !plan.freeDevelopmentTest
  );
}

const size = z.coerce.number().positive().max(200);
export const settings = z
  .object({
    destination: addressSchema,
    key: z.string().regex(/^[\w-]{20,160}$/),
    limit: z.coerce.number().positive().max(100000),
    currency: z.string().regex(/^[A-Z]{3}$/),
    length: size,
    width: size,
    height: size,
    tare: z.coerce.number().positive().max(1000),
    maxWeight: z.coerce.number().positive().max(2500),
    maxItems: z.coerce.number().int().positive().max(100),
    services: z
      .array(
        z
          .string()
          .regex(/^[A-Za-z0-9_. -]+:[A-Za-z0-9_. -]+$/)
          .max(120),
      )
      .min(1)
      .max(50),
    origins: z
      .array(z.string().regex(/^[A-Z]{2}$/))
      .min(1)
      .max(200),
    signer: z.string().trim().max(100),
  })
  .refine(
    (s) =>
      s.maxWeight > s.tare &&
      (s.origins.every((c) => c === s.destination.country) || !!s.signer),
  );
export type Rules = z.infer<typeof settings>;
export function approvedRate(rules: Rules, rates: PostageRate[]) {
  return rates
    .filter(
      (r) =>
        r.currency === rules.currency &&
        Number(r.rate) > 0 &&
        Number(r.rate) <= rules.limit &&
        rules.services.some(
          (v) =>
            v.toLowerCase() === (r.carrier + ":" + r.service).toLowerCase(),
        ),
    )
    .sort((a, b) => Number(a.rate) - Number(b.rate))[0];
}

// No address, weight, currency or recipient comes from the model.
const parcelQuery = `#graphql
 query PostageParcel($order:ID!,$lines:[ID!]!) {
   order(id:$order) { id shippingAddress {name address1 address2 city provinceCode zip countryCodeV2 phone} }
   nodes(ids:$lines) { ... on LineItem {
     id title requiresShipping
     discountedUnitPriceAfterAllDiscountsSet {shopMoney {amount currencyCode}}
     variant {inventoryItem {
       measurement {weight {value unit}}
       harmonizedSystemCode countryCodeOfOrigin
     }}
   }}
 }
`;
type Line = {
  id: string;
  title: string;
  requiresShipping: boolean;
  discountedUnitPriceAfterAllDiscountsSet: {
    shopMoney: { amount: string; currencyCode: string };
  };
  variant?: {
    inventoryItem: {
      measurement: { weight?: { unit: string; value: number } | null };
      harmonizedSystemCode?: string | null;
      countryCodeOfOrigin?: string | null;
    };
  } | null;
};
type ParcelData = {
  order: {
    id: string;
    shippingAddress: Record<string, string | null> | null;
  } | null;
  nodes: (Line | null)[];
};
const ounces: Record<string, number> = {
  GRAMS: 1 / 28.349523125,
  KILOGRAMS: 1000 / 28.349523125,
  OUNCES: 1,
  POUNDS: 16,
};
export async function parcelFor(
  admin: AdminGraphql,
  order: string,
  items: unknown,
  rules: Rules,
) {
  const lines = z
    .array(
      z.object({
        lineItemId: z.string().regex(/^gid:\/\/shopify\/LineItem\/\d+$/),
        quantity: z.number().int().positive(),
      }),
    )
    .min(1)
    .max(100)
    .parse(items);
  requirePostage(
    lines.reduce((n, x) => n + x.quantity, 0) <= rules.maxItems &&
      new Set(lines.map((x) => x.lineItemId)).size === lines.length,
    "package",
  );
  const result = await adminData<ParcelData>(
    admin,
    parcelQuery,
    { order, lines: lines.map((x) => x.lineItemId) },
    "Order unavailable",
  );
  const a = result.order?.shippingAddress;
  requirePostage(
    result.order?.id === order &&
      a?.countryCodeV2 &&
      rules.origins.includes(a.countryCodeV2),
    "route",
  );
  const international = a.countryCodeV2 !== rules.destination.country;
  const f = new FormData();
  for (const [key, val] of Object.entries({
    name: a.name,
    street1: a.address1,
    street2: a.address2,
    city: a.city,
    state: a.provinceCode,
    zip: a.zip,
    country: a.countryCodeV2,
    phone: a.phone,
    ordinary: "yes",
    length: rules.length,
    width: rules.width,
    height: rules.height,
  }))
    if (val) f.set(key, String(val));
  if (international) {
    requirePostage(rules.signer && a.phone, "declaration");
    f.set("signer", rules.signer);
    f.set("certify", "yes");
  }
  let weight = 0;
  for (const { lineItemId, quantity } of lines) {
    const line = result.nodes.find((n) => n?.id === lineItemId);
    const inventory = line?.variant?.inventoryItem;
    const measure = inventory?.measurement.weight;
    requirePostage(
      line?.requiresShipping &&
        inventory &&
        measure &&
        ounces[measure.unit] &&
        measure.value > 0,
      "weight",
    );
    const total = Math.ceil(
      measure.value * ounces[measure.unit] * quantity * 1000,
    );
    weight += total;
    if (international) {
      const money = line.discountedUnitPriceAfterAllDiscountsSet.shopMoney;
      requirePostage(
        money.currencyCode === "USD" &&
          inventory.harmonizedSystemCode &&
          inventory.countryCodeOfOrigin,
        "customs",
      );
      const value = new Prisma.Decimal(money.amount).times(quantity);
      requirePostage(value.gt(0) && value.decimalPlaces() <= 2, "value");
      for (const [k, v] of Object.entries({
        description: line.title,
        quantity,
        value: value.toString(),
        itemWeight: total / 1000,
        origin_country: inventory.countryCodeOfOrigin,
        hs_tariff_number: inventory.harmonizedSystemCode,
      }))
        f.append(k, String(v));
    }
  }
  const packed = Math.ceil(weight + rules.tare * 1000) / 1000;
  requirePostage(packed <= rules.maxWeight, "weight");
  f.set("weight", String(packed));
  return shipmentRequest(f, rules.destination);
}
