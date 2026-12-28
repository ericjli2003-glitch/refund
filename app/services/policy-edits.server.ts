import { refundLimits } from "../refund-limits";
import { orderWindowLimit } from "./order-window.server";
import type { StorePolicy } from "@prisma/client";
import prisma from "../db.server";
import {
  cleanReturnInstructions,
  cleanReturnPolicyUrl,
} from "./return-guidance.server";
import {
  FINAL_SALE_COLLECTION_LIMIT,
  RETURN_RULES_SCOPE,
} from "./verified-customer-returns.server";
import { hasScope, type AdminGraphql } from "./shopify-admin.server";

type Changes = Partial<Omit<StorePolicy, "shop" | "createdAt" | "updatedAt">>;

export type PolicyChecks = {
  hosts: () => Promise<string[]>;
  currency: (location?: string | null) => Promise<string | null>;
  collections: (ids: string[]) => Promise<void>;
  wix?: boolean;
  maxDays?: number;
};

export class PolicyError extends Error {
  constructor(
    message: string,
    public field?: string,
  ) {
    super(message);
  }
}

function field(form: FormData, name: string) {
  const value = form.get(name);
  if (typeof value !== "string" || form.getAll(name).length !== 1)
    throw new PolicyError("Invalid policy field. Reload and try again.");
  return value;
}

function policyNumber(
  raw: string,
  min: number,
  max: number,
  label: string,
  name: string,
) {
  const value = Number(raw);
  if (!raw.trim() || !Number.isFinite(value) || value < min || value > max)
    throw new PolicyError(`Enter ${label} between ${min} and ${max}.`, name);
  return value;
}

const numericRules = {
  returnWindowDays: [1, 365, "a return window in days"],
  maxAutoRefundAmount: [0.01, 100000, "a maximum refund"],
  restockingFeePercent: [0, 100, "a restocking percentage"],
  returnShippingFee: [0, 1000, "a shipping fee"],
} as const;

type NumericRule = keyof typeof numericRules;

export async function parsePolicyEdits(
  form: FormData,
  checks: PolicyChecks,
  current: Pick<
    StorePolicy,
    | NumericRule
    | "refundTiming"
    | "currencyCode"
    | "returnLocationId"
    | "finalSaleCollectionIds"
  >,
) {
  const changes: Changes = {};
  for (const name of [
    "automaticRefundsEnabled",
    "verifiedStoreLinks",
  ] as const) {
    if (!form.has(name)) continue;
    const value = field(form, name);
    if (value !== "true" && value !== "false")
      throw new PolicyError("Invalid switch value.");
    changes[name] = value === "true";
  }
  const confirm = form.get("confirmRules") === "true";
  const enabling =
    changes.automaticRefundsEnabled || changes.verifiedStoreLinks;
  // Check the effective financial rules before granting authority, without
  // writing any untouched values back or blocking unrelated text edits.
  if (form.has("refundTiming") || enabling) {
    const timing = form.has("refundTiming")
      ? field(form, "refundTiming")
      : current.refundTiming;
    if (timing !== "IMMEDIATE" && timing !== "ON_RECEIPT")
      throw new PolicyError("Choose when to refund.", "refundTiming");
    if (form.has("refundTiming")) changes.refundTiming = timing;
  }
  const reviewed = form.get("reviewedCurrency");
  const currencyForLimits =
    typeof reviewed === "string" ? reviewed : current.currencyCode;
  for (const name of Object.keys(numericRules) as NumericRule[]) {
    const edited = form.has(name);
    if (!edited && !enabling && !confirm) continue;
    const [min, max, label] = numericRules[name];
    const value = policyNumber(
      edited ? field(form, name) : String(current[name]),
      min,
      name === "returnWindowDays"
        ? (checks.maxDays ?? max)
        : name === "maxAutoRefundAmount"
          ? refundLimits(currencyForLimits).maximum
          : max,
      label,
      name,
    );
    if (name === "returnWindowDays") {
      if (!Number.isInteger(value))
        throw new PolicyError("Enter a whole number of days.", name);
      if (edited) changes.returnWindowDays = value;
    } else if (edited) {
      changes[name] =
        name === "restockingFeePercent"
          ? String(Math.round(value * 100) / 100)
          : value.toFixed(2);
    }
  }

  if (form.has("returnLocationId")) {
    if (checks.wix)
      throw new PolicyError("Wix does not support a restock location.");
    changes.returnLocationId = field(form, "returnLocationId") || null;
  }
  if (form.has("collectionsEdited")) {
    if (field(form, "collectionsEdited") !== "true")
      throw new PolicyError("Invalid final-sale selection.");
    changes.finalSaleCollectionIds = [
      ...new Set(form.getAll("finalSaleCollectionIds").map(String)),
    ];
  } else if (form.has("finalSaleCollectionIds"))
    throw new PolicyError("Invalid final-sale selection.");

  const effective = { ...current, ...changes };
  if (changes.finalSaleCollectionIds || confirm || enabling) {
    const ids = effective.finalSaleCollectionIds;
    if (ids.length > FINAL_SALE_COLLECTION_LIMIT)
      throw new PolicyError(
        `Choose up to ${FINAL_SALE_COLLECTION_LIMIT} final-sale collections.`,
        "finalSaleCollectionIds",
      );
    // A stored choice may since have been deleted. Only new ones need checking.
    const added = ids.filter(
      (id) => !current.finalSaleCollectionIds.includes(id),
    );
    if (added.length)
      await checks.collections(added).catch((error) => {
        throw new PolicyError(
          error instanceof PolicyError
            ? error.message
            : "Could not check the selected collections.",
          "finalSaleCollectionIds",
        );
      });
  }
  if (
    reviewed ||
    changes.maxAutoRefundAmount ||
    changes.returnShippingFee ||
    changes.returnLocationId ||
    enabling ||
    confirm
  ) {
    const currency = await checks
      .currency(
        enabling ? effective.returnLocationId : changes.returnLocationId,
      )
      .catch((error) => {
        throw error instanceof PolicyError
          ? error
          : new PolicyError(
              "Could not check the store settings. Try again.",
              changes.returnLocationId
                ? "returnLocationId"
                : "maxAutoRefundAmount",
            );
      });
    if (!currency)
      throw new PolicyError(
        "The store currency is unavailable. Try again.",
        changes.returnShippingFee ? "returnShippingFee" : "maxAutoRefundAmount",
      );
    if (
      (reviewed !== null && reviewed !== currency) ||
      (currency !== current.currencyCode &&
        (reviewed !== currency ||
          !changes.maxAutoRefundAmount ||
          !changes.returnShippingFee))
    ) {
      throw new PolicyError(
        "Your store currency changed. Reload and review both amounts before saving.",
        "maxAutoRefundAmount",
      );
    }
    if (currency !== current.currencyCode) changes.currencyCode = currency;
  }
  const hosts = form.has("returnPolicyUrl") ? await checks.hosts() : [];
  try {
    if (form.has("returnInstructions"))
      changes.returnInstructions = cleanReturnInstructions(
        field(form, "returnInstructions"),
      );
  } catch (error) {
    throw new PolicyError(
      error instanceof Error ? error.message : "Check instructions.",
      "returnInstructions",
    );
  }
  try {
    if (form.has("returnPolicyUrl"))
      changes.returnPolicyUrl = cleanReturnPolicyUrl(
        field(form, "returnPolicyUrl"),
        hosts,
      );
  } catch (error) {
    throw new PolicyError(
      error instanceof Error
        ? error.message
        : "Check the return guidance fields.",
      "returnPolicyUrl",
    );
  }
  if (confirm) {
    changes.returnRulesConfirmedAt = new Date();
    changes.returnRulesMismatch = null;
  }
  return changes;
}

export async function savePolicyEdits(
  shop: string,
  form: FormData,
  checks: PolicyChecks,
) {
  const current = await prisma.storePolicy.findUnique({ where: { shop } });
  if (!current)
    throw new PolicyError(
      "Reload the dashboard to finish setting up your store.",
    );
  const data = await parsePolicyEdits(form, checks, current);
  if (!Object.keys(data).length) return false;
  // Turning on automation or confirming rules requires the exact snapshot
  // reviewed. Other changes can safely merge across tabs at column level, and
  // amounts can too while the currency they were typed in is still the saved one.
  const amounts = data.maxAutoRefundAmount || data.returnShippingFee;
  const shownCurrency = form.get("shownCurrency");
  const guard =
    data.automaticRefundsEnabled ||
    data.verifiedStoreLinks ||
    data.returnRulesConfirmedAt ||
    data.finalSaleCollectionIds ||
    data.currencyCode ||
    // A page opened before this field existed.
    (amounts && shownCurrency === null) ||
    form.has("reviewedCurrency");
  const stale =
    "Settings have changed. Reload and review them before saving these changes.";
  if (guard && form.get("version") !== current.updatedAt.toISOString())
    throw new PolicyError(stale);
  if (amounts && !guard && shownCurrency !== current.currencyCode)
    throw new PolicyError(stale);
  const result = await prisma.storePolicy.updateMany({
    where: {
      shop,
      ...(guard ? { updatedAt: current.updatedAt } : {}),
      ...(amounts ? { currencyCode: current.currencyCode } : {}),
    },
    // Two guarded saves within a millisecond must still consume distinct versions.
    data: guard
      ? {
          ...data,
          updatedAt: new Date(
            Math.max(Date.now(), current.updatedAt.getTime() + 1),
          ),
        }
      : data,
  });
  if (!result.count) throw new PolicyError(stale);
  return true;
}

export function shopifyPolicyChecks(
  shop: string,
  admin: AdminGraphql,
  scope?: string,
): PolicyChecks {
  return {
    maxDays: orderWindowLimit(scope),
    async hosts() {
      const directory = await prisma.merchantDirectory.findUnique({
        where: { shop },
        select: { primaryDomain: true },
      });
      return [shop, ...(directory ? [directory.primaryDomain] : [])];
    },
    async currency(location) {
      const response = await admin.graphql(`#graphql
        query AutomaticRefundCurrency {
          shop { currencyCode }
          locations(first: 50, includeInactive: false) { nodes { id } }
        }
      `);
      const result = (await response.json()) as {
        errors?: unknown[];
        data?: {
          shop: { currencyCode: string };
          locations: { nodes: { id: string }[] };
        };
      };
      if (result.errors?.length) return null;
      if (
        location &&
        !result.data?.locations.nodes.some((node) => node.id === location)
      )
        throw new PolicyError("Unknown restock location.", "returnLocationId");
      return result.data?.shop.currencyCode ?? null;
    },
    async collections(ids) {
      if (!hasScope(scope, RETURN_RULES_SCOPE))
        throw new PolicyError(
          "Approve permission to read products before choosing final-sale collections.",
        );
      if (ids.some((id) => !/^gid:\/\/shopify\/Collection\/\d+$/.test(id)))
        throw new PolicyError("Invalid final-sale collection.");
      const response = await admin.graphql(
        `#graphql
        query FinalSaleCollectionsCheck($ids: [ID!]!) {
          nodes(ids: $ids) { ... on Collection { id } }
        }
      `,
        { variables: { ids } },
      );
      const result = (await response.json()) as {
        errors?: unknown[];
        data?: { nodes: ({ id?: string } | null)[] };
      };
      if (
        result.errors?.length ||
        ids.some((id) => !result.data?.nodes.some((node) => node?.id === id))
      )
        throw new PolicyError("Unknown final-sale collection.");
    },
  };
}
