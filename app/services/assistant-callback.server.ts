// Do not trust the assistant name supplied in client metadata or a request
// header. This is the exact hosted callback allowlist for OAuth code delivery.
export function assistantForRedirect(value: string) {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.search ||
    url.hash
  )
    throw new Error("Unsupported assistant callback.");
  if (url.hostname === "claude.ai" && url.pathname === "/api/mcp/auth_callback")
    return "Claude";
  if (
    url.hostname === "chatgpt.com" &&
    (url.pathname === "/connector_platform_oauth_redirect" ||
      /^\/connector\/oauth\/[A-Za-z0-9_-]+$/.test(url.pathname))
  )
    return "ChatGPT";
  if (
    url.hostname === "agent.meta.ai" &&
    url.pathname === "/api/hatch/oauth/callback"
  )
    return "Muse";
  throw new Error(
    "Only the documented ChatGPT, hosted Claude and Muse callbacks are supported.",
  );
}

export function callbackAllowsReturnSubmission(redirectUris: unknown): boolean {
  if (!Array.isArray(redirectUris) || redirectUris.length === 0) return false;
  try {
    const hosts = new Set(redirectUris.map((url) => assistantForRedirect(url)));
    return hosts.size === 1 && (hosts.has("Claude") || hosts.has("Muse"));
  } catch {
    return false;
  }
}
