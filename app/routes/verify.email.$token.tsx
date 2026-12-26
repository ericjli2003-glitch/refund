import {
  Form,
  data,
  redirect,
  useLoaderData,
  useNavigation,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "react-router";
import { merchantLabel } from "../services/merchant-label.server";
import prisma from "../db.server";
import { assistantName } from "../services/agent-access.server";
import {
  privateHeaders,
  unseal,
} from "../services/customer-security.server";
import {
  completeEmailVerification,
  getEmailVerification,
  maskEmail,
  verificationEmailContext,
} from "../services/email-verification.server";
import { ConnectionError } from "../components/ConnectionError";
import "../styles/customer-returns.css";

export const headers = () => ({
  ...privateHeaders,
  "Content-Security-Policy":
    "frame-ancestors 'none'; form-action 'self'; base-uri 'self'",
});

// Opening the link changes nothing, so email security scanners that follow
// links can't confirm on the customer's behalf; only the form does.
export async function loader({ params }: LoaderFunctionArgs) {
  const check = await getEmailVerification(params.token || "");
  const merchant = await prisma.merchantDirectory.findUnique({
    where: { shop: check.shop },
    select: { name: true },
  });
  return data(
    {
      storeName: merchantLabel(merchant?.name ?? check.shop),
      assistant: await assistantName(check.connection.clientId),
      sentTo: maskEmail(unseal(check.sealedEmail, verificationEmailContext(check.id))),
      csrf: check.csrfToken,
    },
    { headers: headers() },
  );
}

export async function action({ request, params }: ActionFunctionArgs) {
  const result = await completeEmailVerification(request, params.token || "");
  return redirect(
    `/verify/email/done?${new URLSearchParams({ outcome: result.outcome })}`,
    { headers: headers() },
  );
}

export default function ConfirmEmail() {
  const info = useLoaderData<typeof loader>();
  const busy = useNavigation().state !== "idle";
  return (
    <main className="customer-returns connection-page">
      <h1>One quick check</h1>
      <p>
        You asked {info.assistant} to help with a return from{" "}
        <strong>{info.storeName}</strong>, using {info.sentTo}.
      </p>
      <p>Which number is {info.assistant} showing you?</p>
      <Form method="post">
        <input type="hidden" name="csrf" value={info.csrf} />
        <label>
          Enter the two-digit number
          <input name="choice" inputMode="numeric" autoComplete="off"
            pattern="[0-9]{2}" maxLength={2} required />
        </label>
        <button type="submit" disabled={busy}>Confirm email</button>
      </Form>
      <Form method="post">
        <input type="hidden" name="csrf" value={info.csrf} />
        <div className="button-row">
          <button name="choice" value="deny" disabled={busy}>
            I didn’t ask for this
          </button>
        </div>
      </Form>
      <p>
        This lets {info.assistant} use this email to find your orders at any
        participating store. Only continue if you started this request.
      </p>
    </main>
  );
}

export function ErrorBoundary() {
  return <ConnectionError />;
}
