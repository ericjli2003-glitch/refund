import { randomUUID } from "node:crypto";
import prisma from "../db.server";
import { seal, unseal } from "./customer-security.server";
import { adminData, type AdminGraphql } from "./shopify-admin.server";
import { readShipping, SHIPPABLE } from "./return-shipping.server";
import {
  address,
  addressSchema,
  easyPost,
  printable,
  PostageError,
  requirePostage,
  shipmentRequest,
  trustedDocument,
  type Shipment,
  type PostageRate,
} from "./easypost.server";

const attachLabel = `#graphql
 mutation AttachPostage($id:ID!, $label:ReverseDeliveryLabelInput!, $tracking:ReverseDeliveryTrackingInput!) {
   reverseDeliveryCreateWithShipping(reverseFulfillmentOrderId:$id,reverseDeliveryLineItems:[],labelInput:$label,trackingInput:$tracking,notifyCustomer:true) {
     reverseDelivery { id }
     userErrors { field }
   }
 }
`;

type Context = { shop: string; admin: AdminGraphql };
const live = () => process.env.GOOPER_LIVE_POSTAGE === "true";
const keyContext = (shop: string) => "postage-account:" + shop;
function credentials(shop: string, cipher: string) {
  const value = JSON.parse(unseal(cipher, keyContext(shop)));
  return {
    key: String(value.key),
    destination: addressSchema.parse(value.destination),
  };
}
const scope = (shop: string, id: string) => ({
  shop,
  id,
  archivedAt: null,
  itemReceivedAt: null,
  returnId: { not: null },
  status: { in: SHIPPABLE },
  NOT: { customerSubjectHash: { startsWith: "redacted-" } },
});
const conflict =
  "Check the return in Shopify. Only a single approved, unreceived return without a label or tracking is eligible.";
const uncertain =
  "Check the existing shipment in EasyPost and the return in Shopify. Do not buy another label.";
async function eligible(shop: string, id: string) {
  const row = await prisma.agentReturn.findFirst({
    where: scope(shop, id),
    select: {
      returnId: true,
      orderName: true,
      postage: true,
      trackingNumber: true,
      trackingDeliveryId: true,
      trackingPendingAt: true,
    },
  });
  requirePostage(
    row?.returnId &&
      !row.trackingNumber &&
      !row.trackingDeliveryId &&
      !row.trackingPendingAt,
    conflict,
  );
  return { ...row, returnId: row.returnId };
}
async function openShipment(admin: AdminGraphql, id: string) {
  const current = await readShipping(admin, id);
  requirePostage(
    current.status === "OPEN" &&
      current.reverseFulfillmentOrderId &&
      !current.delivery,
    conflict,
  );
  return current.reverseFulfillmentOrderId;
}

export async function postagePage(shop: string, id: string) {
  const account = await prisma.postageAccount.findUnique({ where: { shop } });
  const row = id
    ? await prisma.agentReturn.findFirst({
        where: { shop, id },
        select: {
          orderName: true,
          postage: { select: { state: true, shipment: true } },
        },
      })
    : null;
  let destination = null;
  if (account) {
    try {
      destination = credentials(shop, account.credentials).destination;
    } catch {
      /* Allow key replacement even after a rotation. */
    }
  }
  return {
    shop,
    id,
    enabled: live(),
    destination,
    connected: !!account,
    order: row
      ? {
          name: row.orderName || "Approved return",
          state: row.postage?.state,
          shipment: row.postage?.shipment,
        }
      : null,
  };
}

type Choice = {
  shipment: string;
  rate: PostageRate;
  mode: Shipment["mode"];
  revision: string;
  expires: number;
  fulfillment: string;
  returnId: string;
};
type Result = {
  notice?: string;
  error?: string;
  quote?: {
    test: boolean;
    from: string;
    to: string;
    parcel: string;
    rates: Array<{ rate: PostageRate; token: string }>;
  };
  label?: {
    test: boolean;
    url: string;
    tracking: string;
    documents: Array<{ name: string; url: string | null }>;
    shipment: string;
  };
};
function documents(s: Shipment) {
  return {
    test: s.mode === "test",
    shipment: s.id,
    ...printable(s),
    documents: (s.forms || []).map((f) => ({
      name: f.form_type,
      url: trustedDocument(f.form_url),
    })),
  };
}
const expired = "Rate expired or changed. Request fresh rates before buying.";
const rateContext = (shop: string, id: string) =>
  "postage-rate:" + shop + ":" + id;
function unpack(token: string, shop: string, id: string): Choice {
  try {
    return JSON.parse(unseal(token, rateContext(shop, id)));
  } catch {
    throw new PostageError(expired);
  }
}

export async function postageAction(
  { shop, admin }: Context,
  id: string,
  form: FormData,
  send: typeof fetch = fetch,
): Promise<Result> {
  try {
    const intent = form.get("intent");
    requirePostage(shop.endsWith(".myshopify.com"), "Use a Shopify store.");
    if (intent === "disconnect") {
      await prisma.postageAccount.deleteMany({ where: { shop } });
      return {
        notice:
          "EasyPost disconnected. Existing labels remain in Shopify and EasyPost.",
      };
    }
    if (intent === "connect") {
      const destination = address(form);
      const key = String(form.get("apiKey") || "").trim();
      requirePostage(
        /^[A-Za-z0-9_-]{20,160}$/.test(key),
        "Enter a valid EasyPost API key.",
      );
      const values = {
        revision: randomUUID(),
        credentials: seal(
          JSON.stringify({ key, destination }),
          keyContext(shop),
        ),
      };
      await prisma.postageAccount.upsert({
        where: { shop },
        update: values,
        create: { shop, ...values },
      });
      return {
        notice:
          "Account saved. EasyPost verifies your key when you request rates.",
      };
    }
    const record = await eligible(shop, id);
    const account = await prisma.postageAccount.findUnique({ where: { shop } });
    requirePostage(account, "Connect the store’s EasyPost account first.");
    const { key, destination } = credentials(shop, account.credentials);
    const provider = easyPost(key, send);
    if (intent === "quote") {
      requirePostage(!record.postage, uncertain);
      const shipment = shipmentRequest(form, destination);
      const fulfillment = await openShipment(admin, record.returnId);
      const s = await provider.quote(shipment);
      requirePostage(
        !s.postage_label && !s.selected_rate && s.rates.length,
        "No supported rates. Check the route, parcel and carrier accounts or use Shopify’s manual label option.",
      );
      const rates = s.rates
        .sort(
          (a, b) =>
            a.currency.localeCompare(b.currency) ||
            Number(a.rate) - Number(b.rate),
        )
        .map((rate) => {
          const choice: Choice = {
            shipment: s.id,
            rate,
            mode: s.mode,
            expires: Date.now() + 10 * 60_000,
            revision: account.revision,
            fulfillment,
            returnId: record.returnId,
          };
          return {
            rate,
            token: seal(JSON.stringify(choice), rateContext(shop, id)),
          };
        });
      const summary = (a: typeof destination) =>
        [a.name, a.street1, a.street2, a.city, a.state, a.zip, a.country]
          .filter(Boolean)
          .join(", ");
      const p = shipment.parcel;
      return {
        quote: {
          test: s.mode === "test",
          from: summary(shipment.from_address),
          to: summary(destination),
          parcel: `${p.length} × ${p.width} × ${p.height} in · ${p.weight} oz`,
          rates,
        },
      };
    }
    if (intent === "buy") {
      const choice = unpack(String(form.get("token")), shop, id);
      const { rate, mode, shipment, fulfillment } = choice;
      requirePostage(
        form.get("confirm") === "yes" &&
          !record.postage &&
          choice.revision === account.revision &&
          choice.returnId === record.returnId &&
          choice.expires > Date.now(),
        expired,
      );
      requirePostage(mode === "test" || live(), "Live postage is disabled.");
      const check = await provider.read(shipment);
      requirePostage(
        check.id === shipment &&
          !check.postage_label &&
          !check.selected_rate &&
          check.mode === mode &&
          check.rates.some(
            (r) =>
              r.id === rate.id &&
              r.rate === rate.rate &&
              r.currency === rate.currency &&
              r.service === rate.service &&
              r.carrier === rate.carrier,
          ),
        expired,
      );
      requirePostage(
        (await openShipment(admin, record.returnId)) === fulfillment,
        conflict,
      );
      if (mode === "production") {
        // Claim under the same row lock as shopper tracking. The reservation
        // survives a worker crash, timeout, double-click or an ambiguous reply.
        await prisma.$transaction(async (tx) => {
          const lock =
            await tx.$queryRaw`SELECT id FROM "AgentReturn" WHERE id=${id} AND shop=${shop} FOR UPDATE`;
          requirePostage(Array.isArray(lock) && lock.length, conflict);
          requirePostage(
            (await tx.agentReturn.count({
              where: {
                ...scope(shop, id),
                returnId: record.returnId,
                trackingNumber: null,
                trackingDeliveryId: null,
                trackingPendingAt: null,
                postage: null,
              },
            })) &&
              (await tx.postageAccount.count({
                where: { shop, revision: choice.revision },
              })) &&
              choice.expires > Date.now(),
            expired,
          );
          await tx.returnPostage.create({
            data: {
              returnKey: id,
              shipment,
              rate: rate.id,
              fulfillment,
              state: "BUYING",
            },
          });
        });
      }
      const bought = await provider.buy(shipment, rate.id);
      requirePostage(
        bought.id === shipment &&
          bought.mode === mode &&
          bought.selected_rate?.id === rate.id,
        uncertain,
      );
      const label = documents(bought);
      if (mode === "production")
        await prisma.returnPostage.updateMany({
          where: { returnKey: id, shipment, state: "BUYING" },
          data: { state: "PURCHASED" },
        });
      return { label };
    }
    const saved = record.postage;
    requirePostage(
      saved && ["review", "send"].includes(String(intent)),
      uncertain,
    );
    const s = await provider.read(saved.shipment);
    requirePostage(
      s.mode === "production" &&
        s.id === saved.shipment &&
        s.selected_rate?.id === saved.rate,
      uncertain,
    );
    const label = documents(s);
    const where = {
      returnKey: id,
      shipment: s.id,
      record: { ...scope(shop, id), returnId: record.returnId },
    };
    if (intent === "review") {
      if (saved.state === "SENDING") {
        const current = await readShipping(admin, record.returnId);
        const proof = current.delivery?.deliverable;
        requirePostage(
          current.reverseFulfillmentOrderId === saved.fulfillment &&
            proof?.label?.publicFileUrl &&
            proof.tracking?.number === label.tracking,
          uncertain,
        );
        await prisma.returnPostage.updateMany({
          where: { ...where, state: "SENDING" },
          data: { state: "SENT" },
        });
        return {
          notice:
            "Shopify already has this label. No duplicate notification sent.",
        };
      }
      await prisma.returnPostage.updateMany({
        where: { ...where, state: "BUYING" },
        data: { state: "PURCHASED" },
      });
      return { label };
    }
    requirePostage(
      live() &&
        saved.state === "PURCHASED" &&
        form.get("shipment") === s.id &&
        form.get("reviewed") === "yes",
      "Review this label and any customs paperwork before sending.",
    );
    requirePostage(
      (await openShipment(admin, record.returnId)) === saved.fulfillment,
      conflict,
    );
    const claim = await prisma.returnPostage.updateMany({
      where: { ...where, state: "PURCHASED" },
      data: { state: "SENDING" },
    });
    requirePostage(claim.count === 1, uncertain);
    const { reverseDeliveryCreateWithShipping: result } = await adminData<{
      reverseDeliveryCreateWithShipping: {
        reverseDelivery: { id: string } | null;
        userErrors: unknown[];
      };
    }>(
      admin,
      attachLabel,
      {
        id: saved.fulfillment,
        label: { fileUrl: label.url },
        tracking: { number: label.tracking },
      },
      "Cannot confirm Shopify delivery.",
    );
    if (result.userErrors.length && !result.reverseDelivery) {
      await prisma.returnPostage.updateMany({
        where: { ...where, state: "SENDING" },
        data: { state: "PURCHASED" },
      });
      throw new PostageError(
        "Shopify declined the attachment. Check this PDF and the return. Use the existing label if uploading manually.",
      );
    }
    requirePostage(result.reverseDelivery?.id, uncertain);
    await prisma.returnPostage.updateMany({
      where: { ...where, state: "SENDING" },
      data: { state: "SENT" },
    });
    return {
      notice: "Label attached. Shopify was asked to notify the customer.",
    };
  } catch (e) {
    return {
      error:
        e instanceof PostageError
          ? e.message
          : "Could not confirm the result. Check the existing shipment and Shopify return before taking further action.",
    };
  }
}
