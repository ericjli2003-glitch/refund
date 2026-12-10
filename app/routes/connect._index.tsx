import { useState } from "react";
import { data, useLoaderData, type LoaderFunctionArgs } from "react-router";
import { connectorResource } from "../services/agent-access.server";
import { readStorefrontAiHandoff } from "../services/storefront-ai-handoff";
import { privateHeaders } from "../services/customer-security.server";
import "../styles/customer-returns.css";

export const headers = () => ({
  ...privateHeaders,
  "Content-Security-Policy": "frame-ancestors 'none'; base-uri 'self'",
});

// Never derive OAuth/MCP endpoints from a caller-controlled Host header.
export function loader({ request }: LoaderFunctionArgs) {
  return data({
    endpoint: connectorResource(),
    handoff: readStorefrontAiHandoff(new URL(request.url).searchParams),
  }, { headers: headers() });
}

export default function ConnectAllStores() {
  const { endpoint, handoff } = useLoaderData<typeof loader>();
  const [endpointStatus, setEndpointStatus] = useState("");
  const [promptStatus, setPromptStatus] = useState("");
  async function copyText(value: string, label: string, setStatus: (message: string) => void) {
    try {
      await navigator.clipboard.writeText(value);
      setStatus(`${label} copied.`);
    } catch {
      setStatus(`Select the ${label.toLowerCase()} and copy it manually.`);
    }
  }
  return (
    <main className="customer-returns connection-page">
      <header>
        <a href="/stores">← Find a store</a>
        <span>GOOPER.IO · ASSISTANT CONNECTION</span>
      </header>
      <h1>{handoff ? "Start your return in an AI assistant" : "Connect your assistant to Gooper.io for every store."}</h1>
      {handoff && (
        <section>
          <p><a href={handoff.portalUrl}>Continue without an AI assistant</a></p>
          {handoff.assistant === "chatgpt" && (
            <p>
              To complete returns in ChatGPT with Gooper’s custom connection,
              use ChatGPT on the web in a Business, Enterprise, or Edu workspace
              that enables Gooper.io. ChatGPT Pro’s custom connections can read
              information but can’t complete a return. Use the web return portal
              above if your account or workspace doesn’t support this connection.{" "}
              <a href="https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt"
                target="_blank" rel="noopener noreferrer">Check ChatGPT availability</a>.
            </p>
          )}
          <h2>Start a new chat</h2>
          <p>
            If Gooper.io is already connected, copy the message below and paste it in a
            new chat with Gooper.io enabled. Otherwise, connect Gooper.io first using
            the instructions below. Some stores require you to verify your Shopify
            customer account before Gooper.io can find an order.
          </p>
          <label htmlFor="refund-return-starter">Return message</label>
          <textarea id="refund-return-starter" className="return-connection-url"
            readOnly rows={2} value={handoff.prompt}
            onFocus={(event) => event.currentTarget.select()} />
          <button type="button" onClick={() => copyText(handoff.prompt, "Return message", setPromptStatus)}>
            Copy return message
          </button>
          <p role="status" aria-live="polite">{promptStatus}</p>
          <p>
            <a href={handoff.chatUrl} target="_blank" rel="noopener noreferrer">
              {handoff.assistant === "chatgpt" ? "Open ChatGPT" : "Open Claude"}
            </a>
            {handoff.assistant === "other" && " or use another assistant that supports remote MCP."}
          </p>
        </section>
      )}
      <p>
        One connection works with every store that uses Gooper.io. Confirm your
        email once, and Gooper.io finds your orders at the stores you bought from.
      </p>
      <section>
        <h2>1. Add Gooper.io to your assistant</h2>
        <p>
          {handoff?.assistant === "chatgpt" ? (
            <>
              In a ChatGPT account or workspace that supports custom MCP, use{" "}
              <a href="https://developers.openai.com/api/docs/guides/custom-mcp-server" target="_blank"
                rel="noopener noreferrer">Add custom MCP server</a>.
              Name it “Gooper.io” and paste this URL:
            </>
          ) : handoff?.assistant === "other" ? (
            <>
              In Claude, open Customize → Connectors and add a{" "}
              <a href="https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp"
                target="_blank" rel="noopener noreferrer">custom connector</a>.
              Other assistants may call it a remote MCP server. Name it “Gooper.io”
              and paste this URL:
            </>
          ) : (
            <>Add a custom remote MCP connection in ChatGPT, hosted Claude or Muse.
              Name it “Gooper.io” and paste this URL:</>
          )}
        </p>
        <label htmlFor="refund-all-stores-url">Gooper.io connection URL</label>
        <input
          id="refund-all-stores-url"
          className="return-connection-url"
          type="text"
          value={endpoint}
          readOnly
          spellCheck={false}
          onFocus={(event) => event.currentTarget.select()}
        />
        <button type="button" onClick={() => copyText(endpoint, "Connection URL", setEndpointStatus)}>
          Copy connection URL
        </button>
        <p role="status" aria-live="polite">
          {endpointStatus}
        </p>
        <p>
          Choose OAuth if asked, and leave client ID and secret blank. On the
          page that opens, confirm the email you shop with and approve Gooper.io.
          Shopify verification may be required when you request a return.
        </p>
        <p>
          Using Muse? It has no form for this: ask it to “create a custom
          connector for Gooper.io” and give it the URL above. Muse opens the same
          Gooper.io page to confirm your email and approve.
        </p>
        <p>
          Enable Gooper.io in the conversation where you ask for the return.
          If your account doesn’t support custom connections, use the secure
          Gooper.io return portal instead.
        </p>
      </section>
      <section>
        <h2>2. Ask about a return</h2>
        <p>
          Try: “I’d like to return something from [store].” Gooper.io looks for
          your order there using the email you confirmed, so your assistant can
          usually help right away. If you used a different email at that store,
          it asks for confirmation. If Shopify sign-in is required, open the secure
          verification link your assistant gives you. Never paste sign-in codes
          into chat.
        </p>
        <p>
          Stores stay linked while you keep using them, and the connection ends
          after a year without use.
        </p>
      </section>
      <section>
        <h2>3. Stay in control</h2>
        <p>
          Your assistant shows the exact items, any fees and your refund, then
          submits only after you say yes. Gooper.io uses your email only to find your orders,
          never for marketing. See and remove your confirmed emails and stores
          on <a href="/connect/manage">your connection page</a> in the browser
          where you approved Gooper.io, or remove Gooper.io from your assistant at any
          time.
        </p>
      </section>
    </main>
  );
}
