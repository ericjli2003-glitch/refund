import * as z from "zod/v4";

export class PostageError extends Error {}
export function requirePostage(value: unknown, message: string): asserts value {
  if (!value) throw new PostageError(message);
}
const text = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\p{Cc}]+$/u);
const country = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{2}$/);
const optional = text.or(z.literal("")).optional();
export const addressSchema = z
  .object({
    name: text,
    street1: text,
    street2: optional,
    city: text,
    state: optional,
    zip: optional,
    country,
    phone: z
      .string()
      .trim()
      .regex(/^\+?[\d ().-]{7,24}$/)
      .optional(),
    email: z.email().max(254).or(z.literal("")).optional(),
  })
  .refine(
    (a) => !["US", "CA"].includes(a.country) || !!(a.state && a.zip),
    "State and postal code required",
  );
export type Address = z.infer<typeof addressSchema>;
export function address(form: FormData) {
  const parsed = addressSchema.safeParse(Object.fromEntries(form));
  requirePostage(
    parsed.success,
    "Check the name, street, city, two-letter country and phone. Include state and postal code for US and Canadian addresses.",
  );
  return parsed.data;
}
const positive = z.coerce.number().finite().positive().max(100000);
const parcelSchema = z.object({
  length: positive,
  width: positive,
  height: positive,
  weight: positive,
});
const itemSchema = z.object({
  description: text,
  quantity: z.coerce.number().int().positive().max(9999),
  weight: positive.min(0.001),
  value: positive.min(0.01),
  origin_country: country,
  hs_tariff_number: z
    .string()
    .trim()
    .regex(/^\d{6,12}$/),
});

export function shipmentRequest(form: FormData, destination: Address) {
  const from = address(form);
  const parcel = parcelSchema.safeParse(Object.fromEntries(form));
  requirePostage(
    parcel.success,
    "Enter the packed weight in ounces and three dimensions in inches.",
  );
  requirePostage(
    form.get("ordinary") === "yes",
    "Confirm that the carrier can accept this parcel as ordinary goods.",
  );
  const customs =
    from.country !== destination.country || form.get("customs") === "yes";
  const base = {
    // An ordinary prepaid parcel runs from the shopper to the store. Carrier
    // return services can swap addresses or ignore is_return completely.
    from_address: from,
    to_address: destination,
    parcel: parcel.data,
    options: { label_format: "PDF" },
  };
  if (!customs) return base;
  const signature = text.safeParse(form.get("signer"));
  const filing = optional.safeParse(form.get("filing") || "");
  requirePostage(
    signature.success && filing.success && form.get("certify") === "yes",
    "Customs requires an authorized signer and confirmation of the declaration.",
  );
  const rows = form
    .getAll("description")
    .map((_, i) =>
      Object.fromEntries(
        Object.keys(itemSchema.shape).map((k) => [
          k,
          form.getAll(k === "weight" ? "itemWeight" : k)[i],
        ]),
      ),
    );
  const items = z.array(itemSchema).min(1).max(50).safeParse(rows);
  requirePostage(
    items.success,
    "Complete each customs line, including origin, tariff code, quantity, total weight and USD value.",
  );
  requirePostage(
    items.data.reduce((sum, i) => sum + i.weight, 0) <=
      parcel.data.weight + 0.000001,
    "Goods weigh more than the parcel. Check each line’s total weight.",
  );
  return {
    ...base,
    customs_info: {
      contents_type: "returned_goods",
      restriction_type: "none",
      non_delivery_option: "return",
      customs_certify: true,
      customs_signer: signature.data,
      ...(filing.data ? { eel_pfc: filing.data } : {}),
      customs_items: items.data.map((i) => ({ ...i, currency: "USD" })),
    },
  };
}

const rateSchema = z.object({
  id: z.string().regex(/^rate_[a-zA-Z0-9]+$/),
  carrier: text,
  service: text,
  rate: z.string().regex(/^\d{1,7}(\.\d{1,4})?$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
});
export type PostageRate = z.infer<typeof rateSchema>;
const shipmentSchema = z.object({
  id: z.string().regex(/^shp_[a-zA-Z0-9]+$/),
  mode: z.enum(["test", "production"]),
  rates: z.array(rateSchema).default([]),
  selected_rate: rateSchema.nullish(),
  tracking_code: z.string().nullish(),
  refund_status: z.string().nullish(),
  postage_label: z
    .object({
      label_pdf_url: z.string().nullish(),
      label_url: z.string().nullish(),
      label_file_type: z.string().nullish(),
    })
    .nullish(),
  forms: z
    .array(z.object({ form_type: z.string(), form_url: z.string().nullish() }))
    .nullish(),
});
export type Shipment = z.infer<typeof shipmentSchema>;

export function trustedDocument(raw?: string | null) {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (
      url.protocol !== "https:" ||
      url.port ||
      url.username ||
      url.password ||
      !/^(?:easypost-files(?:-test)?\.s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com|files\.easypost\.com)$/.test(
        url.hostname,
      )
    )
      return null;
    return url.href;
  } catch {
    return null;
  }
}
export function printable(s: Shipment) {
  const p = s.postage_label;
  const url = trustedDocument(
    p?.label_pdf_url ||
      (["PDF", "APPLICATION/PDF"].includes(
        p?.label_file_type?.toUpperCase() ?? "",
      ) || /\.pdf(?:\?|$)/i.test(p?.label_url || "")
        ? p?.label_url
        : null),
  );
  requirePostage(
    url && s.tracking_code && !s.refund_status,
    "A tracked, printable PDF could not be verified. Check the shipment in EasyPost. Do not buy another label.",
  );
  return { url, tracking: s.tracking_code };
}

export function easyPost(key: string, send: typeof fetch = fetch) {
  async function request(path: string, body?: unknown) {
    const failure =
      "Could not verify EasyPost’s response. Check the account, shipment and carrier requirements in EasyPost.";
    try {
      const response = await send(
        "https://api.easypost.com/v2/shipments" + path,
        {
          method: body ? "POST" : "GET",
          redirect: "error",
          signal: AbortSignal.timeout(20000),
          headers: {
            Authorization: "Basic " + Buffer.from(key + ":").toString("base64"),
            "Content-Type": "application/json",
          },
          body: body ? JSON.stringify(body) : undefined,
        },
      );
      if (response.status === 401)
        throw new PostageError(
          "EasyPost refused this key. Replace it in label settings.",
        );
      if (!response.ok) throw new PostageError(failure);
      return shipmentSchema.parse(await response.json());
    } catch (e) {
      throw e instanceof PostageError ? e : new PostageError(failure);
    }
  }
  return {
    quote: (shipment: ReturnType<typeof shipmentRequest>) =>
      request("", { shipment }),
    read: (id: string) => request("/" + encodeURIComponent(id)),
    buy: (id: string, rate: string) =>
      request("/" + encodeURIComponent(id) + "/buy", { rate: { id: rate } }),
  };
}
