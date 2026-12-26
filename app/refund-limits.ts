// Amounts in the shop's own currency, never an exchange-rate conversion.
export function refundLimits(currency?: string | null) {
  const amount = currency === "JPY" ? 10000 : currency === "KRW" ? 100000 : 100;
  return { initial: amount.toFixed(2), maximum: amount * 1000 };
}
