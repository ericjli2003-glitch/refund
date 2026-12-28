import type { StorePolicy } from "@prisma/client";

const fields = [
  "automaticRefundsEnabled",
  "verifiedStoreLinks",
  "returnWindowDays",
  "maxAutoRefundAmount",
  "refundTiming",
  "returnLocationId",
  "restockingFeePercent",
  "returnShippingFee",
  "returnInstructions",
  "returnPolicyUrl",
] as const;

type Original = Omit<
  Pick<StorePolicy, (typeof fields)[number]>,
  "returnLocationId"
> & {
  returnLocationId?: string | null;
  finalSaleCollectionIds: string[];
  updatedAt?: Date;
  currencyChanged?: boolean;
  currencyCode?: string | null;
};

// Compare to the snapshot the merchant saw, never a fresh database read.
// Only this delta goes over the wire, even after another tab changed the policy.
export function policyEdits(
  original: Original,
  form: FormData,
  selected?: string[],
) {
  const edits = new FormData();
  edits.set("intent", "patchPolicy");
  for (const name of fields) {
    const value = form.get(name);
    if (typeof value === "string" && value !== String(original[name] ?? ""))
      edits.set(name, value);
  }
  if (
    selected &&
    (selected.length !== original.finalSaleCollectionIds.length ||
      selected.some((id) => !original.finalSaleCollectionIds.includes(id)))
  ) {
    // Explicit empty selection differs from an omitted, unedited list.
    edits.set("collectionsEdited", "true");
    for (const id of selected) edits.append("finalSaleCollectionIds", id);
  }
  if (original.currencyChanged && original.currencyCode) {
    edits.set("reviewedCurrency", original.currencyCode);
    for (const field of ["maxAutoRefundAmount", "returnShippingFee"]) {
      const value = form.get(field);
      if (typeof value === "string") edits.set(field, value);
    }
  } else if (
    original.currencyCode &&
    (edits.has("maxAutoRefundAmount") || edits.has("returnShippingFee"))
  ) {
    // An amount means nothing without the currency it was typed in.
    edits.set("shownCurrency", original.currencyCode);
  }
  if (form.get("confirmRules") === "true") edits.set("confirmRules", "true");
  if (original.updatedAt)
    edits.set("version", original.updatedAt.toISOString());
  return edits;
}
