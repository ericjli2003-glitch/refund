import { randomUUID } from "node:crypto";
import prisma from "../db.server";
import { seal, unseal } from "./customer-security.server";
import { adminData, adminFor, type AdminGraphql } from "./shopify-admin.server";
import {
  readShipping,
  returnShippingFor,
  SHIPPABLE,
} from "./return-shipping.server";
import {
  address,
  easyPost,
  printable,
  requirePostage,
} from "./easypost.server";
import { planStatus, type AppPlan } from "./app-plan.server";
import {
  approvedRate,
  parcelFor,
  settings,
  planIncludesLabels,
} from "./label-rules.server";

const attachLabel = `#graphql
 mutation AttachPostage($id:ID!, $label:ReverseDeliveryLabelInput!, $tracking:ReverseDeliveryTrackingInput!) {
   reverseDeliveryCreateWithShipping(reverseFulfillmentOrderId:$id,reverseDeliveryLineItems:[],labelInput:$label,trackingInput:$tracking,notifyCustomer:true) {
     reverseDelivery { id }
     userErrors { field }
   }
 }
`;
const live = () => process.env.GOOPER_LIVE_POSTAGE === "true";
const keyContext = (shop: string) => "postage-account:" + shop;
function credentials(shop: string, cipher: string) {
  return settings.parse(JSON.parse(unseal(cipher, keyContext(shop))));
}
export async function postagePage(shop: string, plan: AppPlan | null) {
  const account = await prisma.postageAccount.findUnique({ where: { shop } });
  let rules = null;
  if (account)
    try {
      const { key, ...other } = credentials(shop, account.credentials);
      if (key) rules = other;
    } catch {
      /* Allow replacing damaged credentials. */
    }
  return {
    shop,
    rules,
    connected: !!account,
    enabled: live(),
    eligible: planIncludesLabels(plan),
  };
}
export async function configurePostage(
  shop: string,
  plan: AppPlan | null,
  form: FormData,
) {
  if (form.get("intent") === "disconnect") {
    await prisma.postageAccount.deleteMany({ where: { shop } });
    return {
      notice:
        "Automatic labels turned off. Existing purchases remain in EasyPost.",
    };
  }
  try {
    requirePostage(
      shop.endsWith(".myshopify.com") &&
        planIncludesLabels(plan) &&
        form.get("intent") === "enable" &&
        form.get("authorize") === "yes",
      "authorization",
    );
    const entries = (name: string) =>
      String(form.get(name) || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    const rules = settings.parse({
      ...Object.fromEntries(form),
      key: String(form.get("apiKey") || "").trim(),
      destination: address(form),
      origins: entries("origins").map((v) => v.toUpperCase()),
      services: entries("services"),
      currency: String(form.get("currency") || "")
        .trim()
        .toUpperCase(),
      signer: form.get("signer") || "",
    });
    if (rules.origins.some((c) => c !== rules.destination.country))
      requirePostage(form.get("certify") === "yes", "customs");
    const values = {
      revision: randomUUID(),
      credentials: seal(JSON.stringify(rules), keyContext(shop)),
    };
    await prisma.postageAccount.upsert({
      where: { shop },
      update: values,
      create: { shop, ...values },
    });
    return {
      notice: live()
        ? "Automatic return labels enabled for new eligible assistant quotes."
        : "Rules saved. Live postage is currently disabled.",
    };
  } catch {
    return {
      error:
        "Check your plan, key, address, parcel limits, services and authorizations. International routes also need a customs signer and certification.",
    };
  }
}

// Bind consent to the specific rules in force at quote time. No retroactive
// jobs for older returns, replayed confirmations or quotes made in the portal.
export async function postageRevision(shop: string) {
  if (!live() || !shop.endsWith(".myshopify.com")) return undefined;
  return (
    await prisma.postageAccount.findUnique({
      where: { shop },
      select: { revision: true },
    })
  )?.revision;
}

const allowed = ["AWAITING_ITEM", "REFUND_SUBMITTED", "REFUND_RECORDED"];
const active = {
  status: { in: allowed },
  itemReceivedAt: null,
  archivedAt: null,
  trackingNumber: null,
  trackingDeliveryId: null,
  trackingPendingAt: null,
  NOT: { customerSubjectHash: { startsWith: "redacted-" } },
};
type IO = {
  admin: (shop: string) => Promise<AdminGraphql>;
  send: typeof fetch;
};
const production: IO = { admin: adminFor, send: fetch };
const waiting = ["QUEUED", "RUNNING"];
const MAX = 6;

// The lease covers rating and recovery. Only an inserted purchase reservation
// can initiate a buy. A previous reservation always means read-only recovery.
export async function processPostage(returnKey: string, io: IO = production) {
  if (!live()) return;
  const claimed = await prisma.postageJob.updateMany({
    where: {
      returnKey,
      status: { in: waiting },
      nextAttempt: { lte: new Date() },
      record: { status: { in: allowed } },
    },
    data: {
      status: "RUNNING",
      attempts: { increment: 1 },
      nextAttempt: new Date(Date.now() + 180000),
    },
  });
  if (!claimed.count) return;
  const job = await prisma.postageJob.findUnique({
    where: { returnKey },
    include: { record: { include: { postage: true } } },
  });
  if (!job) return;
  const claim = { returnKey, attempts: job.attempts, status: "RUNNING" };
  const finish = async (status: string) => {
    await prisma.postageJob.updateMany({ where: claim, data: { status } });
  };
  const row = job.record;
  const { shop, returnId } = row;
  try {
    if (
      !returnId ||
      !shop.endsWith(".myshopify.com") ||
      !(await prisma.agentReturn.count({ where: { ...active, id: returnKey } }))
    )
      return await finish("UNAVAILABLE");
    const account = await prisma.postageAccount.findUnique({ where: { shop } });
    if (!account || account.revision !== job.revision)
      return await finish(row.postage ? "UNCONFIRMED" : "UNAVAILABLE");
    const rules = credentials(shop, account.credentials);
    const provider = easyPost(rules.key, io.send);
    const admin = await io.admin(shop);
    const stillActive = async () =>
      live() &&
      (await prisma.postageAccount.count({
        where: { shop, revision: job.revision },
      })) === 1 &&
      (await prisma.postageJob.count({
        where: { ...claim, record: { ...active, returnId, shop } },
      })) === 1;
    let saved = row.postage;
    if (saved?.state === "SENT") return await finish("SENT");
    if (!saved) {
      if (
        Date.now() - job.createdAt.getTime() > 24 * 3600_000 ||
        !planIncludesLabels((await planStatus(admin)).plan)
      )
        return await finish("UNAVAILABLE");
      const current = await readShipping(admin, returnId);
      if (current.status !== "OPEN" || current.delivery)
        return await finish("UNAVAILABLE");
      const fulfillment = current.reverseFulfillmentOrderId;
      requirePostage(fulfillment, "waiting for fulfillment");
      const parcel = await parcelFor(
        admin,
        row.orderId,
        row.requestedLineItems,
        rules,
      );
      if (!(await stillActive())) return await finish("UNAVAILABLE");
      const quote = await provider.quote(parcel);
      const rate = approvedRate(rules, quote.rates);
      if (
        !rate ||
        quote.mode !== "production" ||
        quote.postage_label ||
        quote.selected_rate
      )
        return await finish("UNAVAILABLE");
      const check = await provider.read(quote.id);
      const selected = approvedRate(rules, check.rates);
      if (
        check.id !== quote.id ||
        check.mode !== "production" ||
        check.postage_label ||
        check.selected_rate ||
        !selected ||
        selected.id !== rate.id ||
        selected.rate !== rate.rate ||
        selected.carrier !== rate.carrier ||
        selected.service !== rate.service
      )
        return await finish("UNAVAILABLE");
      const fresh = await readShipping(admin, returnId);
      if (
        fresh.status !== "OPEN" ||
        fresh.delivery ||
        fresh.reverseFulfillmentOrderId !== fulfillment ||
        !planIncludesLabels((await planStatus(admin)).plan)
      )
        return await finish("UNAVAILABLE");
      saved = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "AgentReturn" WHERE id=${returnKey} AND shop=${shop} FOR UPDATE`;
        requirePostage(
          live() &&
            (await tx.postageJob.count({
              where: {
                ...claim,
                record: { ...active, shop, returnId, postage: null },
              },
            })) &&
            (await tx.postageAccount.count({
              where: { shop, revision: job.revision },
            })),
          "stale",
        );
        return tx.returnPostage.create({
          data: {
            returnKey,
            shipment: quote.id,
            rate: rate.id,
            fulfillment,
            state: "BUYING",
          },
        });
      });
      if (!(await stillActive())) return await finish("UNCONFIRMED");
      await provider.buy(saved.shipment, saved.rate);
    }
    const shipment = await provider.read(saved.shipment);
    requirePostage(
      shipment.id === saved.shipment &&
        shipment.mode === "production" &&
        shipment.selected_rate?.id === saved.rate,
      "purchase pending",
    );
    const label = printable(shipment);
    const current = await readShipping(admin, returnId);
    if (current.delivery) {
      const proof = current.delivery.deliverable;
      if (
        proof?.label?.publicFileUrl &&
        proof.tracking?.number === label.tracking
      ) {
        await prisma.returnPostage.updateMany({
          where: { returnKey, shipment: saved.shipment },
          data: { state: "SENT" },
        });
        return await finish("SENT");
      }
      return await finish("UNCONFIRMED");
    }
    requirePostage(
      current.status === "OPEN" &&
        current.reverseFulfillmentOrderId === saved.fulfillment &&
        (await stillActive()),
      "not open",
    );
    // A timeout after sending must only check Shopify, never notify twice.
    const sending = await prisma.returnPostage.updateMany({
      where: {
        returnKey,
        shipment: saved.shipment,
        state: { in: ["BUYING", "PURCHASED"] },
        record: { ...active, shop, returnId },
      },
      data: { state: "SENDING" },
    });
    requirePostage(sending.count, "waiting for notification");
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
      "Attachment unavailable",
    );
    if (result.userErrors.length && !result.reverseDelivery) {
      await prisma.returnPostage.updateMany({
        where: { returnKey, shipment: saved.shipment, state: "SENDING" },
        data: { state: "PURCHASED" },
      });
    }
    requirePostage(result.reverseDelivery?.id, "waiting for attachment");
    await prisma.returnPostage.updateMany({
      where: { returnKey, shipment: saved.shipment, state: "SENDING" },
      data: { state: "SENT" },
    });
    await finish("SENT");
  } catch {
    const reserved = await prisma.returnPostage.count({ where: { returnKey } });
    if (job.attempts >= MAX)
      return await finish(reserved ? "UNCONFIRMED" : "UNAVAILABLE");
    await prisma.postageJob.updateMany({
      where: claim,
      data: {
        status: "QUEUED",
        nextAttempt: new Date(Date.now() + 10000 * 2 ** (job.attempts - 1)),
      },
    });
  }
}
export async function runPostageQueue() {
  if (!live()) return;
  const due = await prisma.postageJob.findMany({
    where: {
      status: { in: waiting },
      nextAttempt: { lte: new Date() },
      record: { status: { in: allowed } },
    },
    select: { returnKey: true },
    orderBy: { nextAttempt: "asc" },
    take: 4,
  });
  await Promise.all(due.map((j) => processPostage(j.returnKey)));
}

export function startPostageQueue() {
  if (!live()) return;
  const tick = async () => {
    try {
      await runPostageQueue();
    } catch {
      console.warn("postage_queue_unavailable");
    } finally {
      setTimeout(tick, 10000).unref();
    }
  };
  setTimeout(tick, 1000).unref();
}

export async function assistantShipping(
  shop: string,
  quoteId: string,
  subject: string,
  fulfil = false,
  io: IO = production,
) {
  if (!live()) return [];
  const jobs = await prisma.postageJob.findMany({
    where: {
      record: {
        shop,
        customerSubjectHash: subject,
        OR: [
          { idempotencyKey: quoteId },
          { idempotencyKey: { startsWith: quoteId + ":" } },
        ],
        status: { in: SHIPPABLE },
        itemReceivedAt: null,
      },
    },
    select: {
      returnKey: true,
      status: true,
      record: { select: { orderId: true } },
    },
  });
  const summary = jobs.map((j) => ({
    orderId: j.record.orderId,
    status: j.status,
  }));
  if (!fulfil || !jobs.length) return summary;
  // Try to return the printable link in the same MCP reply. The durable
  // worker finishes slow jobs independently of the chat transport.
  const prepare = async () => {
    await Promise.all(
      jobs
        .filter((j) => j.status === "QUEUED")
        .map((j) => processPostage(j.returnKey, io)),
    );
    const shipping = await returnShippingFor(
      { shop, customerSubjectHash: subject },
      await io.admin(shop),
      jobs.map((j) => j.returnKey),
    );
    return jobs.map((j) => {
      const result = shipping.find((r) => r.agentReturnId === j.returnKey);
      return {
        orderId: j.record.orderId,
        status: result?.automaticLabelStatus || j.status,
        labelUrl: result?.labelUrl || null,
        trackingNumber: result?.trackingNumber || null,
      };
    });
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      prepare().catch(() => summary),
      new Promise<typeof summary>((resolve) => {
        timer = setTimeout(() => resolve(summary), 4500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
