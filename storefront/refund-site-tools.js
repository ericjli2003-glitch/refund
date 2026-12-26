(() => {
  const roots = Array.from(
    document.querySelectorAll("[data-refund-site-tools]"),
  );
  const panelDefaults = new WeakMap();

  // Theme editor reloads can replace the entire block after the asset runs.
  document.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    const root = event.target.closest("[data-refund-site-tools]");
    if (!root) return;
    const dialog = root.querySelector("[data-refund-dialog]");
    if (event.target.closest("[data-refund-close]")) dialog?.close();
    if (!event.target.closest("[data-refund-launcher]") || !dialog?.showModal) return;
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    openReturnPanel(root);
    if (dialog.open) event.preventDefault();
  });
  document.addEventListener("close", (event) => {
    if (!(event.target instanceof Element) || !event.target.matches("[data-refund-dialog]")) return;
    event.target.closest("[data-refund-site-tools]")?.querySelector("[data-refund-launcher]")?.setAttribute("aria-expanded", "false");
  }, true);

  if (roots.length === 0) return;

  function proxyPrefix(root) {
    const value = root.dataset.proxyPrefix?.trim() || "/apps/refund";
    // A theme setting is not an origin. Reject absolute URLs, protocol
    // relative paths, URL-encoding, traversal, queries and fragments.
    return /^\/(apps|a|community|tools)\/[a-zA-Z0-9_-]+$/.test(value) ? value : null;
  }

  for (const root of roots) {
    const prefix = proxyPrefix(root);
    const guide = root.querySelector("[data-refund-proxy-guide]");
    if (guide) guide.textContent = prefix
      ? `at ${prefix}/agents.md`
      : "available through the Gooper.io connector or the store";
    if (root.dataset.hostedIntake === "true") continue;
    if (prefix) root.dataset.intakeMcpUrl = `${window.location.origin}${prefix}/mcp`;
  }

  function readStore(root) {
    return {
      domain: (root.dataset.shopDomain || window.location.hostname).toLowerCase(),
      name: root.dataset.shopName || window.location.hostname,
      customerAuthenticated:
        root.dataset.customerAuthenticated === "true",
      portalUrl: panelDefault(root).portalUrl,
      hosted: root.dataset.hostedIntake === "true" &&
        window.location.pathname === `/stores/${root.dataset.shopDomain}` &&
        new URL(root.dataset.portalUrl, window.location.origin).origin === window.location.origin,
      prefix: proxyPrefix(root),
    };
  }

  function panelDefault(root) {
    let current = panelDefaults.get(root);
    if (!current) {
      const link = root.querySelector(".refund-site-tools__account-link");
      const status = root.querySelector("[data-refund-status]");
      current = {
        portalUrl: root.dataset.portalUrl || link?.getAttribute("href"),
        status: status?.textContent ?? "",
      };
      panelDefaults.set(root, current);
    }
    return current;
  }

  function openReturnPanel(root, request = {}) {
    const dialog = root.querySelector("[data-refund-dialog]");
    const launcher = root.querySelector("[data-refund-launcher]");
    const status = root.querySelector("[data-refund-status]");
    const requestedItem = request.itemName || request.orderName;
    const link = root.querySelector(".refund-site-tools__account-link");
    // Older embeds can lack an absolute portal URL. Always open the
    // panel, even when optional intent parameters cannot be appended.
    const initial = panelDefault(root);
    let url;
    try {
      if (initial.portalUrl) url = new URL(initial.portalUrl, window.location.origin);
    } catch { /*! Keep the server-rendered return link. */ }
    for (const field of ["orderName", "itemName"]) {
      if (url && typeof request[field] === "string") url.searchParams.set(field, request[field].slice(0, 120));
    }
    if (url && link) link.href = url.toString();

    if (status && requestedItem) {
      const prefix = root.dataset.intentPrefix || "Return request for";
      status.textContent = `${prefix} ${requestedItem}`;
    } else if (status) {
      status.textContent = initial.status;
    }

    if (dialog && typeof dialog.showModal === "function" && !dialog.open) {
      dialog.showModal();
    }

    if (launcher) launcher.setAttribute("aria-expanded", "true");
  }

  async function proxyJson(store, route, body) {
    if (!store.prefix) throw new Error("Gooper proxy path unavailable.");
    const path = store.hosted
      ? body ? "/api/return-intake" : "/api/merchants?query="+encodeURIComponent(store.domain)
      : `${store.prefix}/${route}`;
    if (store.hosted && body) body = {...body, merchant:store.domain};
    const response = await fetch(new URL(path, window.location.origin), {
      mode: "same-origin",
      credentials: "same-origin",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
      headers: {
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    if (!response.headers.get("content-type")?.includes("application/json"))
      throw new Error("Gooper proxy did not return JSON.");
    return { response, payload: await response.json() };
  }

  async function verifiedReadiness(store, connectionOnly = false) {
    const { response, payload } = await proxyJson(
      store,
      connectionOnly ? "readiness.json?check=connection" : "readiness.json",
    );
    if (store.hosted && response.ok && payload?.status === "matched" &&
        payload.merchants?.length === 1 && payload.merchants[0].shop === store.domain)
      return { readiness:{ status:"preflight_passed",merchant:payload.merchants[0] }, readinessHttpStatus:response.status };
    if (store.hosted || !response.ok || payload?.kind !== "gooper_storefront_readiness" ||
      payload.connected !== true || payload.merchant?.shop !== store.domain ||
      payload.pathPrefix !== store.prefix)
      throw new Error("Gooper proxy did not identify this store.");
    return { readiness: payload, readinessHttpStatus: response.status };
  }

  const recovery = "Use the visible return link or contact the merchant using the information on your order confirmation.";

  async function returnOptions(store) {
    try {
      return {
        ...(await verifiedReadiness(store)),
        nextStep: "Use start_return. The customer must complete Shopify verification before purchase lookup.",
      };
    } catch {
      return {
        readiness: { status: "unavailable", recovery },
        readinessHttpStatus: 503,
        nextStep: recovery,
      };
    }
  }

  function validateDraft(store, result) {
    const url = new URL(result?.continueUrl);
    const portal = new URL(store.portalUrl, window.location.origin);
    if (url.protocol !== "https:" || url.origin !== portal.origin ||
      url.username || url.password ||
      url.pathname !== `/returns/${store.domain}` ||
      result.merchant?.shop !== store.domain ||
      result.status !== "verification_required" ||
      result.authenticationRequired !== true || result.confirmationRequired !== true ||
      result.returnSubmitted !== false || result.refundSubmitted !== false)
      throw new Error("Gooper proxy did not return a verified draft link.");
    return url.href;
  }

  const modelContext = document.modelContext;
  if (window.top !== window || !modelContext?.registerTool || window.__refundSiteToolsRegistered) return;

  window.__refundSiteToolsRegistered = true;
  const root = roots[0];
  const store = readStore(root);

  const tools = [
    {
      name: "get_store_return_options",
      description:
        `Check how to start a return or refund for an item bought from ${store.name}, including the merchant's published return policy link and instructions. ` +
        "Use this when a customer asks about returning or refunding a purchase from this store.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
      },
      execute: async () => ({
        ...(await returnOptions(store)),
        storeName: store.name,
        storeDomain: store.domain,
        returnsSupported: true,
        customerAuthenticated: store.customerAuthenticated,
        portalAuthenticationRequired: true,
      }),
    },
    {
      name: "start_return",
      description:
        `Start a secure return draft for a purchase from ${store.name}. ` +
        "Returns a Shopify verification URL and correlation ID. It does not read purchases, create a return, or issue a refund.",
      inputSchema: {
        type: "object",
        properties: {
          orderName: {
            type: "string",
            maxLength: 120,
            description: "Optional order number or name mentioned by the customer.",
          },
          itemName: {
            type: "string",
            maxLength: 120,
            description: "Optional product or item mentioned by the customer.",
          },
        },
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
      execute: async (request = {}) => {
        try {
          // A merchant may accidentally choose another app's proxy path.
          // Check Gooper's merchant-bound response before sending any hints.
          await verifiedReadiness(store, true);
          // Retry the same intent with the same key, including after navigation.
          // Store no order/item text or customer credentials in browser storage.
          const intent = JSON.stringify([store.domain, request.orderName || "", request.itemName || ""]);
          const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(intent));
          const fingerprint = Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, "0")).join("");
          const storageKey = `refund-intake:${fingerprint}`;
          let idempotencyKey = crypto.randomUUID();
          try {
            const saved = JSON.parse(sessionStorage.getItem(storageKey) || "null");
            if (saved?.expiresAt > Date.now()) idempotencyKey = saved.key;
            sessionStorage.setItem(storageKey, JSON.stringify({ key: idempotencyKey, expiresAt: Date.now() + 25 * 60_000 }));
          } catch { /*! Storage may be unavailable. Starting a new draft cannot submit money. */ }
          const { response, payload: result } = await proxyJson(store, "start-return", {
            idempotencyKey,
            orderName: request.orderName,
            itemName: request.itemName,
          });
          if (!response.ok) throw new Error("Return draft unavailable.");
          const continueUrl = validateDraft(store, result);
          openReturnPanel(root, request);
          const link = root.querySelector(".refund-site-tools__account-link");
          if (link) link.href = continueUrl;
          return {
            ...result,
            storeName: store.name,
            customerAuthenticated: store.customerAuthenticated,
          };
        } catch {
          openReturnPanel(root);
          return {
            isError: true,
            status: "temporarily_unavailable",
            message: "The store's Gooper return tool is unavailable. No return or refund was submitted.",
            recovery,
          };
        }
      },
    },
  ];

  (async () => {
    const controller = new AbortController();
    try {
      for (const tool of tools) {
        await modelContext.registerTool(tool, { signal: controller.signal });
      }
    } catch {
      controller.abort();
      window.__refundSiteToolsRegistered = false;
    }
  })();
})();
