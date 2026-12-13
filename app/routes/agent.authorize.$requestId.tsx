import { useEffect, useState } from "react";
import {
  Form,
  data,
  useActionData,
  useFetcher,
  useLoaderData,
  useNavigation,
  useRevalidator,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
  type ShouldRevalidateFunction,
} from "react-router";
import { ConnectionError } from "../components/ConnectionError";
import {
  assistantForRedirect,
  finishAgentConsent,
  getAgentAuthorizationRequest,
} from "../services/agent-oauth-flow.server";
import {
  consentEmailState,
  removeConsentEmail,
  resendConsentCode,
  sendConsentCode,
  verifyConsentCode,
} from "../services/consent-email.server";
import {
  appOrigin,
  privateHeaders,
  safeEqual,
} from "../services/customer-security.server";
import { emailConfigured } from "../services/email.server";
import "../styles/customer-returns.css";

export const headers = () => ({
  ...privateHeaders,
  "Content-Security-Policy":
    "frame-ancestors 'none'; form-action 'self'; base-uri 'self'",
});

type EmailEntry = Awaited<ReturnType<typeof consentEmailState>>[number];
type StepResult = { ok: boolean; message: string };

// One connection for every store in the Gooper.io network. It needs no store
// sign-in; once email is set up, the customer confirms the email they shop
// with before allowing it.
export async function loader({ request, params }: LoaderFunctionArgs) {
  const flow = await getAgentAuthorizationRequest(request, params.requestId || "");
  const emailStep = emailConfigured();
  return data(
    {
      assistant: assistantForRedirect(flow.redirectUri),
      callbackHost: new URL(flow.redirectUri).hostname,
      scopes: flow.scopes,
      csrf: flow.csrfToken,
      emailStep,
      emails: emailStep ? await consentEmailState(flow.id) : ([] as EmailEntry[]),
    },
    { headers: headers() },
  );
}

export async function action({ request, params }: ActionFunctionArgs) {
  const rawId = params.requestId || "";
  const flow = await getAgentAuthorizationRequest(request, rawId);
  const text = await request.clone().text();
  if (text.length > 8192)
    throw new Response("Request too large.", { status: 413, headers: privateHeaders });
  const form = new URLSearchParams(text);
  // Email-step actions stay on this page; Allow and Cancel finish consent.
  if (form.has("intent")) {
    if (
      request.headers.get("Origin") !== appOrigin() ||
      request.headers.get("Content-Type")?.split(";")[0] !==
        "application/x-www-form-urlencoded" ||
      form.getAll("csrf").length !== 1 ||
      !safeEqual(form.get("csrf") || "", flow.csrfToken)
    )
      throw new Response("Invalid request.", { status: 403, headers: privateHeaders });
    const checkId = form.get("checkId") || "";
    const respond = (result: StepResult) => data(result, { headers: headers() });
    switch (form.get("intent")) {
      case "send":
        return respond(await sendConsentCode(flow, form.get("email") || ""));
      case "resend":
        return respond(await resendConsentCode(flow, checkId));
      case "verify":
        return respond(await verifyConsentCode(flow.id, checkId, form.get("code") || ""));
      case "remove":
        return respond(await removeConsentEmail(flow.id, checkId));
    }
    throw new Response("Unknown request.", { status: 400, headers: privateHeaders });
  }
  const finished = await finishAgentConsent(request, rawId);
  const location = finished.headers.get("Location");
  const callback = location ? new URL(location) : null;
  // Cancelling goes straight back. For an approved request, show the shopper
  // a handoff back to the assistant instead of starting any return.
  if (!callback?.searchParams.has("code")) return finished;
  const assistant = assistantForRedirect(flow.redirectUri);
  const setCookie = finished.headers.get("Set-Cookie");
  return data(
    {
      connected: {
        assistant,
        continueUrl: callback.href,
        settingsUrl: connectorSettingsUrl(assistant, flow.clientId),
      },
    },
    { headers: { ...headers(), ...(setCookie ? { "Set-Cookie": setCookie } : {}) } },
  );
}

// Allow uses up the request, so reloading this page's data afterwards would
// fail; the last-step screen needs nothing more from the server.
export const shouldRevalidate: ShouldRevalidateFunction = ({
  actionResult,
  defaultShouldRevalidate,
}) =>
  actionResult && typeof actionResult === "object" && "connected" in actionResult
    ? false
    : defaultShouldRevalidate;

export function ErrorBoundary() {
  return <ConnectionError />;
}

// A picture of the setting to choose in the assistant, not a working control:
// the toggle itself lives in the assistant's own settings.
function AlwaysAllowPreview({ assistant }: { assistant: string }) {
  const groups =
    assistant === "Muse" ? ["Gooper.io"] : ["Read-only tools", "Write/delete tools"];
  return (
    <figure className="setting-preview">
      <div aria-hidden="true">
        {groups.map((group) => (
          <div key={group} className="setting-preview-row">
            <span>{group}</span>
            <span className="setting-preview-pill">✓ {allowLabel(assistant)}</span>
          </div>
        ))}
      </div>
      <figcaption>
        What to choose in {assistant}: {settingsPath(assistant)}
      </figcaption>
    </figure>
  );
}

const settingsPath = (assistant: string) =>
  assistant === "Claude"
    ? "Customize → Connectors → Gooper.io → Tool permissions"
    : "Settings → Connectors → Gooper.io";

// Muse holds each connector to read-only, approval for every action, or allow.
const allowLabel = (assistant: string) =>
  assistant === "Muse" ? "Allow" : "Always allow";
const askLabel = (assistant: string) =>
  assistant === "Muse" ? "Require approval" : "Ask for approval";

// Claude names a connector's page after the OAuth client it registered with
// us, so this opens Gooper.io's own permissions instead of the whole list.
// Muse signs in from a browser in Meta's cloud, so a new tab would open there
// rather than on the customer's device; it gets no settings link.
const connectorSettingsUrl = (assistant: string, clientId: string) => {
  if (assistant === "Muse" || assistant === "ChatGPT") return null;
  const list = "https://claude.ai/customize/connectors";
  return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(clientId)
    ? `${list}/${clientId}`
    : list;
};

// Finishing happens in this tab, the way assistants expect their sign-in window
// to return, without navigating to a permissions page. If the customer taps
// nothing, the connection still finishes long before its code expires.
const AUTO_FINISH_SECONDS = 60;

function ConnectedStep({
  assistant,
  continueUrl,
}: {
  assistant: string;
  continueUrl: string;
}) {
  const [seconds, setSeconds] = useState(AUTO_FINISH_SECONDS);
  const [finishing, setFinishing] = useState(false);
  useEffect(() => {
    if (finishing) return;
    if (seconds <= 0) {
      setFinishing(true);
      window.location.assign(continueUrl);
      return;
    }
    const timer = window.setTimeout(() => setSeconds((value) => value - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [seconds, finishing, continueUrl]);
  if (assistant === "ChatGPT" || assistant === "Claude") {
    return (
      <main className="customer-returns connection-page">
        <header>
          <span>GOOPER.IO</span>
          <span>CONNECT {assistant.toUpperCase()}</span>
        </header>
        <h1>Finish connecting to {assistant}</h1>
        {assistant === "Claude" ? (
          <p className="lead">
            You can keep Claude’s tool approval prompts on. A quote is not a
            refund. Check the items, fees and refund amount before confirming
            a return in Claude.
          </p>
        ) : (
          <p className="lead">
            Back in ChatGPT, select Gooper.io and name the store you want to return
            something to. Keep tool approval prompts on if you prefer. ChatGPT
            can check a quote, but it does not submit a return or issue a refund.
          </p>
        )}
        <a
          className="return-button"
          href={continueUrl}
          onClick={() => setFinishing(true)}
        >
          Return to {assistant}
        </a>
        <p className="consent-email-hint" role="status">
          {finishing
            ? `Returning to ${assistant}.`
            : `Returning to ${assistant} in ${seconds} second${seconds === 1 ? "" : "s"}.`}
        </p>
      </main>
    );
  }
  const allow = allowLabel(assistant);
  return (
    <main className="customer-returns connection-page">
      <header>
        <span>GOOPER.IO</span>
        <span>STEP 3 OF 3</span>
      </header>
      <h1>One tap to finish, then set Gooper.io to {allow}</h1>
      <p className="lead">
        Tap below to finish connecting. Then, in {assistant}, open{" "}
        {settingsPath(assistant)} and choose <strong>{allow}</strong> so your
        returns don’t stop at every step.
      </p>
      <AlwaysAllowPreview assistant={assistant} />
      <div className="button-row">
        <a
          className="return-button"
          href={continueUrl}
          onClick={() => setFinishing(true)}
        >
          Finish connecting
        </a>
      </div>
      <p className="consent-email-hint" role="status" aria-live="polite">
        {finishing
          ? `Finishing your connection in ${assistant}.`
          : `If you don’t tap anything, we’ll finish connecting in ${seconds} second${seconds === 1 ? "" : "s"}.`}{" "}
        Gooper.io sits under {settingsPath(assistant)}; if its tools haven’t
        loaded yet, refresh that page once the connection finishes. You can also
        choose <strong>{allow}</strong> the first time {assistant} asks to
        use a Gooper.io tool in your chat.
      </p>
      <details>
        <summary>What happens if I leave it on “{askLabel(assistant)}”?</summary>
        <p>
          {assistant} stops and waits for you to tap Allow before each step:
          finding the store, looking up your order, working out your refund and
          submitting the return. One return can take four or more extra taps,
          and it pauses whenever you step away. Either way, Gooper.io only
          submits returns you ask for, and checks with you first if a fee
          applies.
        </p>
      </details>
    </main>
  );
}

const descriptions: Record<string, string> = {
  "returns:read": "Find eligible purchases at the Gooper.io store you choose.",
  "returns:quote": "Calculate a refund quote, including any fees. This does not submit a return or issue a refund.",
  "returns:submit":
    "Submit returns and refunds to your original payment method, each one after you say yes to the exact items and amount.",
};

function Note({ result }: { result?: StepResult }) {
  if (!result) return null;
  return (
    <p role={result.ok ? "status" : "alert"} className="consent-email-note">
      {result.message}
    </p>
  );
}

function PendingEmail({ entry, csrf }: { entry: EmailEntry; csrf: string }) {
  const verify = useFetcher<StepResult>();
  const resend = useFetcher<StepResult>();
  const busy = verify.state !== "idle" || resend.state !== "idle";
  return (
    <div className="consent-email-pending">
      <verify.Form method="post">
        <input type="hidden" name="csrf" value={csrf} />
        <input type="hidden" name="intent" value="verify" />
        <input type="hidden" name="checkId" value={entry.id} />
        <label>
          Enter the 6-digit code we sent to {entry.email}
          <input
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]{6}"
            maxLength={6}
            required
          />
        </label>
        <button disabled={busy}>Confirm</button>
      </verify.Form>
      <Note result={verify.data} />
      <p className="consent-email-hint">
        Opened the email on another device? Tap the button there and choose{" "}
        <strong>{entry.matchNumber}</strong>. This page will update on its own.
      </p>
      <resend.Form method="post">
        <input type="hidden" name="csrf" value={csrf} />
        <input type="hidden" name="intent" value="resend" />
        <input type="hidden" name="checkId" value={entry.id} />
        <button className="return-link" disabled={busy}>
          Didn’t get it? Resend code
        </button>
      </resend.Form>
      <Note result={resend.data} />
    </div>
  );
}

function ConfirmedEmail({ entry, csrf }: { entry: EmailEntry; csrf: string }) {
  const remove = useFetcher<StepResult>();
  return (
    <li>
      <span>✓ {entry.email}</span>
      <remove.Form method="post">
        <input type="hidden" name="csrf" value={csrf} />
        <input type="hidden" name="intent" value="remove" />
        <input type="hidden" name="checkId" value={entry.id} />
        <button className="return-link" disabled={remove.state !== "idle"}>
          Remove
        </button>
      </remove.Form>
    </li>
  );
}

function EmailStep({ emails, csrf }: { emails: EmailEntry[]; csrf: string }) {
  const add = useFetcher<StepResult>();
  const revalidator = useRevalidator();
  const [adding, setAdding] = useState(false);
  const confirmed = emails.filter((entry) => entry.confirmed);
  const pending = emails.filter((entry) => !entry.confirmed);
  // Picks up a tap on the email's button from another device.
  useEffect(() => {
    if (!pending.length) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible" && revalidator.state === "idle")
        void revalidator.revalidate();
    }, 4000);
    return () => window.clearInterval(timer);
  }, [pending.length, revalidator]);
  useEffect(() => {
    if (add.state === "idle" && add.data?.ok) setAdding(false);
  }, [add.state, add.data]);
  const showForm = emails.length === 0 || adding;
  return (
    <section className="consent-email" aria-labelledby="confirm-email">
      <h2 id="confirm-email">Confirm your email</h2>
      <p>
        Gooper.io uses it to find your orders at any store that uses Gooper.io, so
        returns in your chat just work. We never use it for marketing.
      </p>
      {confirmed.length > 0 && (
        <ul className="consent-email-list">
          {confirmed.map((entry) => (
            <ConfirmedEmail key={entry.id} entry={entry} csrf={csrf} />
          ))}
        </ul>
      )}
      {pending.map((entry) => (
        <PendingEmail key={entry.id} entry={entry} csrf={csrf} />
      ))}
      {showForm ? (
        <add.Form method="post">
          <input type="hidden" name="csrf" value={csrf} />
          <input type="hidden" name="intent" value="send" />
          <label>
            What email do you use when you shop online?
            <input type="email" name="email" autoComplete="email" required />
          </label>
          <button disabled={add.state !== "idle"}>Send code</button>
          {add.data && !add.data.ok && <Note result={add.data} />}
        </add.Form>
      ) : (
        <button type="button" className="return-link" onClick={() => setAdding(true)}>
          + Add another email
        </button>
      )}
    </section>
  );
}

export default function AgentConsent() {
  const info = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const connected = result && "connected" in result ? result.connected : null;
  const busy = useNavigation().state !== "idle";
  const needsEmail = info.emailStep && !info.emails.some((entry) => entry.confirmed);
  if (connected) return <ConnectedStep {...connected} />;
  const emailDone = !needsEmail;
  const isChatGPT = info.assistant === "ChatGPT";
  return (
    <main className="customer-returns connection-page">
      <header>
        <span>GOOPER.IO</span>
        <span>CONNECT {info.assistant.toUpperCase()}</span>
      </header>
      <h1>Connect {info.assistant} to Gooper.io</h1>
      <p className="lead">
        {isChatGPT
          ? "One connection lets you check return options at participating stores in ChatGPT."
          : "One connection works with every store that uses Gooper.io, so you can return things right in your chat."}
      </p>
      <ol className="connect-steps">
        {info.emailStep && (
          <li className={emailDone ? "done" : "current"}>
            <EmailStep emails={info.emails} csrf={info.csrf} />
          </li>
        )}
        <li className={emailDone ? "current" : "upcoming"}>
          <section aria-labelledby="allow-step">
            <h2 id="allow-step">Allow {info.assistant}</h2>
            {isChatGPT ? <p>
              ChatGPT can check purchases at the store you choose. Getting a
              quote does not issue a refund. To submit a return, use the store’s
              returns page or contact the store.
            </p> : <p>
              {info.assistant} can find your orders and handle returns for you,
              including items from more than one order at the same store. It
              always shows the exact items, any fees and your refund, and asks
              once before anything is submitted. Refunds go back to your original
              payment method.
            </p>}
            {info.assistant === "Claude" && (
              <p>You can keep Claude’s tool approval prompts on.</p>
            )}
            <Form method="post">
              <input type="hidden" name="csrf" value={info.csrf} />
              <div className="button-row">
                <button name="decision" value="allow" disabled={busy || needsEmail}>
                  Allow {info.assistant} access
                </button>
                <button
                  name="decision"
                  value="deny"
                  className="secondary"
                  disabled={busy}
                >
                  Cancel
                </button>
              </div>
              {needsEmail && (
                <p className="consent-email-hint">Confirm your email first.</p>
              )}
            </Form>
          </section>
        </li>
        {info.assistant === "Muse" && <li className="upcoming">
          <section aria-labelledby="always-allow">
            <h2 id="always-allow">Turn on {allowLabel(info.assistant)}</h2>
            <p>
              Right after you allow, open {settingsPath(info.assistant)} in
              Muse and choose <strong>Allow</strong> so returns finish without
              stopping.
            </p>
            {emailDone && <AlwaysAllowPreview assistant={info.assistant} />}
            <details>
              <summary>
                What happens if I leave it on “{askLabel(info.assistant)}”?
              </summary>
              <p>
                {info.assistant} stops and waits for you to tap Allow before each
                step: finding the store, looking up your order, working out your
                refund and submitting the return. One return can take four or more
                extra taps, and it pauses whenever you step away.
              </p>
            </details>
          </section>
        </li>}
      </ol>
      <details className="fine-print">
        <summary>What {info.assistant} can do, and how your data is used</summary>
        <ul>
          {info.scopes.filter((scope) => !isChatGPT || scope !== "returns:submit").map((scope) => (
            <li key={scope}>{descriptions[scope]}</li>
          ))}
        </ul>
        <p>
          {info.emailStep
            ? "Gooper.io finds your order at a store using the emails you confirm here. If you used a different email, your assistant asks and sends a quick confirmation."
            : "When you ask about a return, your assistant asks for the email you used at that store and sends a quick confirmation."}{" "}
          {isChatGPT
            ? "Each store’s return rules still apply. Nothing is submitted in ChatGPT. "
            : "Each store’s return rules still apply, and nothing is submitted until you say yes to the exact items and refund. "}
          Stores stay connected while
          you keep using them, and the connection ends after a year without use.
        </p>
        <p>
          See and remove your confirmed emails and stores at{" "}
          <a href="/connect/manage">your connection page</a> in this browser, or
          remove Gooper.io from your assistant at any time. Gooper.io sends the
          connection back to <strong>{info.callbackHost}</strong>.
        </p>
      </details>
    </main>
  );
}
