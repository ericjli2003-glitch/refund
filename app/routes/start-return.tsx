import {
  data,
  redirect,
  useLoaderData,
  useActionData,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "react-router";
import {
  intakeSchema,
  startReturnIntake,
} from "../services/return-intake.server";
import { privateHeaders } from "../services/customer-security.server";
import "../styles/customer-returns.css";

export const headers = () => privateHeaders;
export async function loader({ request }: LoaderFunctionArgs) {
  const url = new URL(request.url);
  return data(
    {
      merchant: url.searchParams.get("merchant")?.slice(0, 2048) ?? "",
      orderName: url.searchParams.get("orderName")?.slice(0, 120) ?? "",
      itemName: url.searchParams.get("itemName")?.slice(0, 120) ?? "",
    },
    { headers: privateHeaders },
  );
}
export async function action({ request }: ActionFunctionArgs) {
  if (request.method !== "POST") throw new Response(null, { status: 405 });
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin)
    throw new Response(null, { status: 403 });
  const form = await request.formData();
  const parsed = intakeSchema.safeParse({
    merchant: form.get("merchant"),
    orderName: form.get("orderName") || undefined,
    itemName: form.get("itemName") || undefined,
  });
  if (!parsed.success)
    return data(
      {
        error:
          "Enter the store name or website. Order and item details must each be 120 characters or fewer.",
      },
      { status: 400, headers: privateHeaders },
    );
  try {
    const result = await startReturnIntake(parsed.data);
    if (result.status === "verification_required")
      return redirect(result.continueUrl, { headers: privateHeaders });
    return data({ error: result.message }, { headers: privateHeaders });
  } catch {
    return data(
      {
        error: "We could not identify that store. Nothing has been submitted.",
      },
      { status: 503, headers: privateHeaders },
    );
  }
}

export default function StartReturn() {
  const initial = useLoaderData<typeof loader>();
  const error = useActionData<typeof action>()?.error;
  return (
    <main className="customer-returns">
      <header>
        <span>GOOPER.IO · CUSTOMER RETURNS</span>
      </header>
      <h1>Where did you buy it?</h1>
      <p>
        Enter the store name or website to find its return service. You’ll
        verify your purchase with the store before reviewing a refund.
      </p>
      {error && (
        <section className="return-error" role="alert">
          {error}
        </section>
      )}
      <section>
        <form
          method="post"
          action="/start-return"
          className="return-intake-form"
        >
          <label>
            Store name or website
            <input
              name="merchant"
              defaultValue={initial.merchant}
              type="text"
              required
              maxLength={2048}
              placeholder="The store's name or store.example.com"
              autoComplete="off"
            />
          </label>
          <label>
            Order number (optional)
            <input
              name="orderName"
              defaultValue={initial.orderName}
              type="text"
              maxLength={120}
              placeholder="#1001"
            />
          </label>
          <label>
            Item (optional)
            <input
              name="itemName"
              defaultValue={initial.itemName}
              type="text"
              maxLength={120}
              placeholder="Snowboard"
            />
          </label>
          <button type="submit">Continue</button>
        </form>
      </section>
      <footer>
        Nothing is submitted until you confirm the exact items and refund
        amount. <a href="/privacy">Privacy</a>
      </footer>
    </main>
  );
}
