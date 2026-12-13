import { useState } from "react";
import { data, useLoaderData } from "react-router";
import { connectorResource } from "../services/agent-access.server";
import { privateHeaders } from "../services/customer-security.server";
import "../styles/customer-returns.css";

export const headers = () => ({
  ...privateHeaders,
  "Content-Security-Policy": "frame-ancestors 'none'; base-uri 'self'",
});

// Never derive OAuth/MCP endpoints from a caller-controlled Host header.
export function loader() {
  return data({ endpoint: connectorResource() }, { headers: headers() });
}

export default function ConnectAllStores() {
  const { endpoint } = useLoaderData<typeof loader>();
  const [copyStatus, setCopyStatus] = useState("");
  async function copyEndpoint() {
    try {
      await navigator.clipboard.writeText(endpoint);
      setCopyStatus("Connection URL copied.");
    } catch {
      setCopyStatus("Select the URL above and copy it manually.");
    }
  }
  return (
    <main className="customer-returns connection-page">
      <header>
        <a href="/stores">← Find a store</a>
        <span>GOOPER.IO · ASSISTANT CONNECTION</span>
      </header>
      <h1>Connect your assistant to Gooper.io for every store.</h1>
      <p>
        One connection works with participating stores. Start with the store
        you want to return something to and the email you used at checkout.
      </p>
      <section>
        <h2>1. Add Gooper.io to your assistant</h2>
        <p>
          In <a href="https://chatgpt.com/plugins">ChatGPT Plugins</a>, choose
          <strong> Add custom MCP server</strong> if available. Name it “Gooper.io”
          and paste this URL. Your account or workspace has to allow custom
          plugins. In hosted Claude or Muse, use the same URL for a custom connector.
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
        <button type="button" onClick={copyEndpoint}>
          Copy connection URL
        </button>
        <p role="status" aria-live="polite">
          {copyStatus}
        </p>
        <p>
          Choose OAuth if asked, and leave client ID and secret blank. On the
          Gooper.io page that opens, confirm the email you shop with and approve
          the connection. Enter your verification code there, not in the chat.
        </p>
        <p>
          Using Muse? It has no form for this: ask it to “create a custom
          connector for Gooper.io” and give it the URL above. Muse opens the same
          Gooper.io page to confirm your email and approve.
        </p>
        <p>
          In a new ChatGPT conversation, type <strong>@</strong> and select
          Gooper.io. You can keep ChatGPT’s tool approval prompts on.
        </p>
      </section>
      <section>
        <h2>2. Ask about a return</h2>
        <p>
          Try: “Can I return my [item] from [store]? Check the refund amount
          without submitting.” If the store or item is unclear, choose the
          right match before the assistant quotes it. If you used a different
          email at checkout, you may need to confirm that address too.
        </p>
        <p>
          Stores stay linked while you keep using them, and the connection ends
          after a year without use.
        </p>
      </section>
      <section>
        <h2>3. Stay in control</h2>
        <p>
          A quote is not a refund. In ChatGPT, Gooper.io can check your items,
          fees, and expected refund. To submit a return, use the store’s returns
          page or contact the store. In other assistants, any eligible return
          that Gooper.io can submit still needs your confirmation first.
          Gooper.io uses your email only to find your orders,
          never for marketing. See and remove your confirmed emails and stores
          on <a href="/connect/manage">your connection page</a> in the browser
          where you approved Gooper.io, or remove Gooper.io from your assistant at any
          time.
        </p>
      </section>
    </main>
  );
}
