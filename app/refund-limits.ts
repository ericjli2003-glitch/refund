// Amounts in the shop's own currency, never an exchange-rate conversion.
// Suggested starting amounts only. Existing merchant limits are never rescaled.
const startingAmounts = new Map<string, number>([
  ["JPY", 10_000], ["KRW", 100_000], ["VND", 2_000_000], ["IDR", 1_000_000],
  ["LAK", 2_000_000], ["UZS", 1_000_000], ["PYG", 500_000], ["KHR", 300_000],
  ["COP", 300_000], ["UGX", 300_000], ["TZS", 200_000], ["MNT", 200_000],
  ["MMK", 100_000], ["NGN", 100_000], ["RWF", 100_000], ["CLP", 75_000],
  ["HUF", 30_000], ["ISK", 10_000],
]);

export function refundLimits(currency?: string | null) {
  const amount =
    startingAmounts.get(currency?.trim().toUpperCase() ?? "") ?? 100;
  return { initial: amount.toFixed(2), maximum: amount * 1000 };
}

export function displayPolicy<T extends { currencyCode: string | null }>(
  policy: T,
  currency: string | null,
) {
  if (!currency || currency === policy.currencyCode)
    return { ...policy, currencyChanged: false };
  return {
    ...policy,
    currencyChanged: true,
    currencyCode: currency,
    maxAutoRefundAmount: refundLimits(currency).initial,
    returnShippingFee: "0.00",
  };
}
