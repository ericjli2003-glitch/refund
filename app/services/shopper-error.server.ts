// Only copy composed for shoppers is suitable for a tool response.
export class ShopperError extends Error {}

// The safe text of a ShopperError, or of the one another error was raised for.
// Text from Shopify, Wix, the database or the network is never returned.
export function shopperText(error: unknown): string | null {
  let current = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    if (current instanceof ShopperError) return current.message;
    current = current.cause;
  }
  return null;
}

// Shopify or Wix turned the request down before anything moved.
export function refusedReturn(error: unknown) {
  const reason = (shopperText(error) ?? "The store's system turned this return down.")
    .replace(/(?:\s*Nothing was submitted\.)+$/, "");
  return new ShopperError(
    `Nothing was submitted and no refund was issued. ${reason} Tell the shopper. Get a new quote before trying again. Submit only if they say yes again. Otherwise suggest contacting the store.`,
    { cause: error },
  );
}

// What failed and where, never the message: it can hold an email, a token or a
// provider's reply. Frames are read only after the message in the stack.
export function errorForLog(error: unknown) {
  if (!(error instanceof Error)) return { type: typeof error };
  const { message, stack = "", cause } = error;
  const at = message ? stack.indexOf(message) : 0;
  const { code, status } = error as { code?: unknown; status?: unknown };
  const causeCode = (cause as { code?: unknown } | undefined)?.code;
  const known = (value: unknown) =>
    typeof value === "string" && /^[A-Z][A-Z0-9_]{1,30}$/.test(value) ? value : undefined;
  return {
    type: error.constructor.name,
    code: known(code) ?? known(causeCode),
    status: typeof status === "number" ? status : undefined,
    at: at < 0 ? [] : [...stack.slice(at + message.length)
      .matchAll(/^\s+at .*?([\w.-]+\.[cm]?[jt]sx?:\d+):\d+\)?$/gm)]
      .slice(0, 4).map((match) => match[1]),
  };
}
