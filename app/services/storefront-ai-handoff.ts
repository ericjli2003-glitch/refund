// Share only a public store identifier and a generic return request. Never
// reuse portal parameters, a draft URL, or customer data in assistant links.
const shopDomain = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com(?![\s\S])/;

export function readStorefrontAiHandoff(params: URLSearchParams) {
  const merchant = params.get("merchant")?.toLowerCase() ?? "";
  const assistant = params.get("assistant");
  if (!shopDomain.test(merchant) || (assistant !== "chatgpt" && assistant !== "other")) {
    return null;
  }
  return {
    assistant,
    prompt: `Use Gooper.io to help me start a return for a purchase from ${merchant}. Show my options before submitting anything.`,
    // Fixed destinations. The shopper decides whether to paste the starter.
    chatUrl: assistant === "chatgpt" ? "https://chatgpt.com/" : "https://claude.ai/new",
    portalUrl: `/start-return?merchant=${encodeURIComponent(merchant)}`,
  };
}
