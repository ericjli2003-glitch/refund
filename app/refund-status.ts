// A Shopify refund record is not proof that money reached the customer's bank.
export function refundPaymentStatus(
  transactions: Array<{ kind: string; status: string }>,
  hasMore = false,
) {
  const refunds = transactions.filter((transaction) => transaction.kind.toUpperCase() === "REFUND");
  const statuses = refunds.map((transaction) => transaction.status.toUpperCase());
  if (statuses.some((status) => status === "FAILURE" || status === "ERROR")) return "FAILED";
  if (hasMore || !statuses.length) return "UNKNOWN";
  if (statuses.every((status) => status === "SUCCESS")) return "SUCCESS";
  if (statuses.every((status) => ["SUCCESS", "PENDING", "AWAITING_RESPONSE"].includes(status))) return "PENDING";
  return "UNKNOWN";
}

// The platform that holds the store's orders, as customers know it. Wix sites
// are keyed "wix-<instanceId>"; every other store is a Shopify store. (This
// module also runs in the browser, so it doesn't import the server helper.)
const platformName = (shop?: string | null) => (shop?.startsWith("wix-") ? "Wix" : "Shopify");

export function describeRefundProgress(record: {
  status: string;
  refundStatus?: string | null;
  shop?: string | null;
  itemReceivedAt?: Date | string | null;
}) {
  const platform = platformName(record.shop);
  if (record.status === "RESOLVED") {
    return {
      title: "Resolved by the store",
      message: "The store marked this return resolved. Contact the store for payment or inventory details.",
    };
  }
  if (record.status === "NOT_SUBMITTED") {
    return {
      title: "Not submitted",
      message: `${platform} didn't accept this return request, so nothing was submitted and no refund was issued. Get a fresh quote and confirm it before trying again, or contact the store.`,
    };
  }
  if (record.status === "NEEDS_ATTENTION" || record.refundStatus === "FAILED") {
    return {
      title: "Merchant review needed",
      message: "This return needs the merchant's attention. A refund may be incomplete. Contact the merchant and do not submit another refund for these items.",
    };
  }
  if (record.status === "RECEIVING") {
    return {
      title: "Item received",
      message: "The store is checking the refund. Check its status before taking any further action.",
    };
  }
  if (record.status === "AWAITING_ITEM") {
    return {
      title: "Return approved, refund when the store receives it",
      message: "Your return is approved. This store refunds your original payment method after it receives the item. Follow the store's return instructions and keep any shipping receipt or tracking number.",
    };
  }
  if (["REFUND_SUBMITTED", "REFUND_RECORDED"].includes(record.status)) {
    return {
      title: record.refundStatus === "SUCCESS" ? `Refund processed by ${platform}` : "Refund submitted",
      message: record.refundStatus === "SUCCESS"
        ? `${platform} reports successful refund processing through the original payment processor. Your bank may still take time to post the credit.${record.itemReceivedAt ? "" : " Follow the store's instructions for sending the item back."}`
        : `${platform} has recorded your refund request to the original payment method. Payment completion is not yet confirmed here. Bank posting time may vary. Follow the store's instructions for sending the item back.`,
    };
  }
  return {
    title: "Return submission in progress",
    message: "A return submission has started. No completed payment is confirmed here. Check its status before attempting anything else; contact the merchant if it remains unchanged.",
  };
}
