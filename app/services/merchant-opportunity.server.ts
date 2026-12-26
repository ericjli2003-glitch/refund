import * as z from "zod/v4";
import prisma from "../db.server";
import { digest } from "./customer-security.server";
import { installedStores } from "./store-platform.server";
import { publishedDirectory } from "./directory-visibility.server";
import { lookupHost, normalizeMerchantName } from "./merchant-directory.server";

// Reject phone-like runs, including punctuation and spaced digits. A
// canonical UUID in a generated shop hostname is not a phone number.
const phoneLike = (value: string) =>
  /(?:\d[\s().+-]*){7}/.test(
    value.replace(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/gi, ""),
  );

// Only a business label/domain is accepted. Never save a URL path/query, email,
// conversation, order hint, product, customer identifier, IP address, or token.
export function opportunityLabel(value: string) {
  const input = value.normalize("NFKC").trim();
  if (!input || input.length > 2048 || /[@\p{Cc}\p{Cf}]/u.test(input))
    return null;
  if (/[:/\\.]/.test(input)) {
    try {
      return lookupHost(input);
    } catch {
      if (
        /:\/\/|\\|^\w+:|^\/|\.{2}/.test(input) &&
        !/^[\p{L}\p{N} ]+: [\p{L}\p{N} /]+$/u.test(input)
      )
        return null;
    }
  }
  const label = input.replace(/\s+/g, " ");
  if (
    /\b(?:ignore|disregard|override)\b.*\b(?:instructions?|prompts?|rules?)\b/i.test(
      label,
    ) ||
    label.split(" ").length > 12
  )
    return null;
  return label.length <= 120 &&
    !phoneLike(label) &&
    /[\p{L}\p{N}]/u.test(label) &&
    /^[\p{L}\p{M}\p{N} &+.,!:/‘'’()-]+$/u.test(label)
    ? label
    : null;
}
export const discoveryFailureSchema = z
  .object({
    merchant: z
      .string()
      .min(1)
      .max(2048)
      .refine(
        (value) => opportunityLabel(value) !== null,
        "Provide only a merchant name or HTTPS domain.",
      ),
  })
  .strict();

export const stoppedDiscovery = {
  status: "stopped" as const,
  returnSubmitted: false,
  refundSubmitted: false,
  nextStep:
    "Stop here, and let the customer know kindly that this store doesn't offer returns through Gooper.io yet, so the store itself is the best place to ask. Don't start a return, look up purchases, quote, substitute another store or item, ask for a URL instead, or contact the store yourself. Nothing has been submitted.",
};

// Process-local abuse budget; no customer identifiers or IP addresses are kept.
// Public reports remain unverified, even when they mention an installed store.
let windowStart = 0;
let writes = 0;
let day = -1;
let dailyWrites = 0;
export async function recordMerchantOpportunity(
  merchant: string,
  source: "intake" | "lookup" | "discovery_report",
  now = new Date(),
) {
  const merchantLabel = opportunityLabel(merchant);
  if (
    !merchantLabel ||
    !/\p{L}/u.test(merchantLabel) ||
    phoneLike(merchantLabel)
  )
    return false;
  const today = Math.floor(now.getTime() / 86_400_000);
  if (day !== today) {
    day = today;
    dailyWrites = 0;
  }
  if (now.getTime() - windowStart >= 60_000) {
    windowStart = now.getTime();
    writes = 0;
  }
  if (writes >= 30 || dailyWrites >= 1000)
    throw new Response(
      "Discovery reporting is temporarily unavailable. Stop without submitting a return.",
      { status: 429 },
    );
  writes++;
  dailyWrites++;
  const profiles = await prisma.merchantDirectory.findMany({
    where: {
      ...publishedDirectory,
      OR: [
        { shop: merchantLabel },
        { primaryDomain: merchantLabel },
        { aliases: { has: normalizeMerchantName(merchantLabel) } },
      ],
    },
    select: { shop: true },
    take: 100,
  });
  const installed = profiles.length
    ? [
        ...(
          await installedStores(profiles.map((profile) => profile.shop))
        ).keys(),
      ]
    : [];
  const knownShop = installed.length === 1 ? installed[0] : null;
  const kind = knownShop
    ? "DISCOVERY_GAP"
    : installed.length > 1
      ? "AMBIGUOUS_MATCH"
      : "UNRESOLVED_MERCHANT";
  const id = digest(
    `opportunity:v1:${normalizeMerchantName(merchantLabel)}:${now.toISOString().slice(0, 10)}`,
  );
  await prisma.merchantOpportunity.deleteMany({
    where: { expiresAt: { lte: now } },
  });
  await prisma.merchantOpportunity.upsert({
    where: { id },
    create: {
      id,
      merchantLabel,
      knownShop,
      kind,
      source,
      firstSeenAt: now,
      lastSeenAt: now,
      expiresAt: new Date(now.getTime() + 90 * 86_400_000),
    },
    update: { lastSeenAt: now, knownShop, kind },
  });
  return true;
}

export async function noteUnresolvedMerchant(
  merchant: string,
  source: "intake" | "lookup",
  correlationId: string,
) {
  try {
    await recordMerchantOpportunity(merchant, source);
  } catch {
    console.warn("merchant_opportunity_record_failed", { correlationId });
  }
  // A diagnostics outage can never turn a failed lookup into a return flow.
}
