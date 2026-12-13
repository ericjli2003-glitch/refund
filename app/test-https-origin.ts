// The portal requires HTTPS even when CI's HTTP smoke server uses localhost.
// Only wrap the origin-dependent calls in serial node:test cases.
export async function withHttpsAppOrigin<T>(run: () => Promise<T>) {
  const original = process.env.SHOPIFY_APP_URL;
  process.env.SHOPIFY_APP_URL = "https://refund.test";
  try {
    return await run();
  } finally {
    if (original === undefined) delete process.env.SHOPIFY_APP_URL;
    else process.env.SHOPIFY_APP_URL = original;
  }
}
