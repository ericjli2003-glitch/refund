// Reserved for automated review of this app. Use canonical shop IDs only,
// never merchant names, aliases, or general words such as "test".
const reviewPrefix = "app-review-8b53d388-r";
const qaShops = [
  "gooper-billing-review-nov-5.myshopify.com",
  "gooper-manual-rehearsal.myshopify.com",
  "gooper-review-qa.myshopify.com",
  "testing-bl7vdfur.myshopify.com",
];

export function isReviewShop(shop: string) {
  return shop.startsWith(reviewPrefix);
}

export function canListShop(shop: string) {
  return !isReviewShop(shop) && !qaShops.includes(shop);
}

// Apply before take/ordering so private rows cannot crowd out public results.
export const publishedDirectory = {
  discoveryPublished: true,
  shop: { notIn: qaShops, not: { startsWith: reviewPrefix } },
};
