import assert from "node:assert/strict";
import test from "node:test";
import { withHttpsAppOrigin } from "./test-https-origin";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createStaticHandler,
  createStaticRouter,
  StaticRouterProvider,
} from "react-router";
import ConnectAllStores, { loader as connectLoader } from "./routes/connect._index";
import AgentConsent from "./routes/agent.authorize.$requestId";

async function renderPage(
  Component: typeof ConnectAllStores,
  path: string,
  loader: () => unknown,
  action?: () => unknown,
) {
  const handler = createStaticHandler([{ Component, path, loader, action }]);
  const data = await handler.query(
    new Request(`https://refund.test${path}`, {
      method: action ? "POST" : "GET",
    }),
  );
  assert.ok(!(data instanceof Response));
  const router = createStaticRouter(handler.dataRoutes, data);
  return renderToStaticMarkup(
    <StaticRouterProvider router={router} context={data} hydrate={false} />,
  );
}

test("public connect page explains how to add Gooper.io and get a quote safely", async () => {
  const html = await withHttpsAppOrigin(() =>
    renderPage(ConnectAllStores, "/connect", connectLoader),
  );
  assert.match(html, /https:\/\/chatgpt\.com\/plugins/);
  assert.match(html, /Add custom MCP server/);
  assert.match(html, /https:\/\/refund\.test\/mcp"/);
  assert.match(html, /verification code there, not in the chat/);
  assert.match(html, /without submitting/);
  assert.match(html, /quote is not a refund/);
  assert.doesNotMatch(html, /Always allow/);
});

const loadConsent = (assistant: string) => ({
  assistant,
  callbackHost: assistant === "ChatGPT" ? "chatgpt.com" : "claude.ai",
  scopes: ["returns:read", "returns:quote", "returns:submit"],
  csrf: "test-csrf",
  emailStep: false,
  emails: [],
});

test("ChatGPT consent and handoff leave host approval prompts on", async () => {
  const path = "/agent/authorize/test";
  const load = () => loadConsent("ChatGPT");
  const before = await renderPage(AgentConsent, path, load);
  assert.match(before, /at the store you choose/);
  assert.match(before, /Getting a quote does not issue a refund/);
  assert.match(before, /returns page or contact the store/);
  assert.doesNotMatch(before, /Always allow/);
  assert.doesNotMatch(before, /each one after you say yes/);
  const after = await renderPage(AgentConsent, path, load, () => ({
    connected: {
      assistant: "ChatGPT",
      continueUrl: "https://chatgpt.com/connector_platform_oauth_redirect?code=test",
      settingsUrl: null,
    },
  }));
  assert.match(after, /Return to ChatGPT/);
  assert.match(after, /connector_platform_oauth_redirect\?code=test/);
  assert.match(after, /does not submit a return or issue a refund/);
  assert.doesNotMatch(after, /Always allow|#settings/);
});

test("Claude keeps tool approvals available before consent and after connecting", async () => {
  const path = "/agent/authorize/test";
  const load = () => loadConsent("Claude");
  const before = await renderPage(AgentConsent, path, load);
  assert.match(before, /Allow Claude access/);
  assert.match(before, /each one after you say yes to the exact items and amount/);
  const after = await renderPage(AgentConsent, path, load, () => ({
    connected: {
      assistant: "Claude",
      continueUrl: "https://claude.ai/api/mcp/auth_callback?code=test",
      settingsUrl: "https://claude.ai/customize/connectors/test",
    },
  }));
  for (const html of [before, after]) {
    assert.match(html, /keep Claude’s tool approval prompts on/);
    assert.doesNotMatch(html, /Always allow|Write\/delete tools|Read-only tools|customize\/connectors|setting-preview/);
  }
  assert.match(after, /Return to Claude/);
  assert.match(after, /auth_callback\?code=test/);
  assert.match(after, /quote is not a refund/);
  assert.match(after, /before confirming a return in Claude/);
});
