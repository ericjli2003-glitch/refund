import { ShopperError } from "./shopper-error.server";
import { randomUUID } from "node:crypto";
import { merchantLabel } from "./merchant-label.server";
import prisma from "../db.server";
import { publishedDirectory } from "./directory-visibility.server";
import {
  findPublishedMerchants,
  lookupHost,
  looksLikeWebsite,
  ownsWebsite,
  websiteHosts,
  resolveMerchant,
  merchantProfilePath,
  normalizeMerchantName,
} from "./merchant-directory.server";
import { appOrigin } from "./customer-security.server";
import { installedStores, publicWebsite } from "./store-platform.server";
import {
  noteUnresolvedMerchant,
  opportunityLabel,
  stoppedDiscovery,
} from "./merchant-opportunity.server";

const askFirst =
  "Ask the clarification question and wait for the shopper to answer. Only then use the confirmed store's website or shop key. Do not connect a store, look up orders, or quote a return before confirmation.";

// A store only named like the website that was typed may not be that website.
function namedLikeWebsite(
  query: string,
  profile: { shop: string; primaryDomain: string },
) {
  if (!looksLikeWebsite(query)) return false;
  try {
    return !ownsWebsite(profile, lookupHost(query));
  } catch {
    return true;
  }
}

export async function lookupMerchant(query: string, recordFailure = false) {
  const profiles = query.trim() ? await findPublishedMerchants(query) : [];
  if (profiles.length !== 1) {
    if (recordFailure && query.trim())
      await noteUnresolvedMerchant(query, "lookup", randomUUID());
    return {
      ...stoppedDiscovery,
      status: profiles.length ? ("ambiguous" as const) : ("not_found" as const),
      merchants: [],
    };
  }
  const { name, shop, primaryDomain } = profiles[0];
  const merchants = [
    {
      name: merchantLabel(name),
      shop,
      domain: publicWebsite(primaryDomain),
      returnPage: appOrigin() + merchantProfilePath(shop),
    },
  ];
  if (namedLikeWebsite(query, profiles[0]))
    return {
      status: "confirm_merchant" as const,
      returnSubmitted: false,
      refundSubmitted: false,
      merchants,
      selectionRequired: true,
      question: merchantClarificationQuestion(merchants),
      nextStep: askFirst,
    };
  return {
    status: "matched" as const,
    merchants,
    nextStep:
      "Open the verified merchant returnPage and use start_return only if you have not already stopped this request after a discovery failure.",
  };
}

// Words nearly every store name could carry, so "Blue Sky Co." and "blueskyshop"
// compare as the same name.
const NAME_FILLER = new Set([
  "the",
  "co",
  "company",
  "inc",
  "llc",
  "ltd",
  "shop",
  "store",
  "official",
]);

// A store name as only its distinguishing letters and digits.
function merchantNameWords(value: string) {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word && !NAME_FILLER.has(word));
}

export function compactMerchantName(value: string) {
  return merchantNameWords(value).join("");
}

// Levenshtein distance, giving up once it passes max.
export function editDistance(a: string, b: string, max: number) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      best = Math.min(best, current[j]);
    }
    if (best > max) return max + 1;
    previous = current;
  }
  return previous[b.length];
}

// Whether a customer's spelling plausibly means this store: the same name once
// spacing, punctuation and filler words are ignored, or a typo or two away.
// Short names must match exactly, since one letter changes them entirely.
export function similarMerchantName(query: string, candidate: string) {
  const typedWords = merchantNameWords(query);
  const nameWords = merchantNameWords(candidate);
  const typed = typedWords.join("");
  const name = nameWords.join("");
  if (!typed || !name) return false;
  if (typed === name) return true;
  // A shopper might add a descriptor, e.g. "Pied Piper Tech". Only trim one
  // whole edge word, and require a distinctive multiword name underneath.
  if (
    nameWords.length >= 2 &&
    name.length >= 7 &&
    typedWords.length === nameWords.length + 1 &&
    (typedWords.slice(0, -1).join(" ") === nameWords.join(" ") ||
      typedWords.slice(1).join(" ") === nameWords.join(" "))
  )
    return true;
  const allowed = typed.length >= 10 ? 2 : typed.length >= 5 ? 1 : 0;
  return allowed > 0 && editDistance(typed, name, allowed) <= allowed;
}

// How a candidate store matched, so the assistant can say how sure it is.
export type MatchedBy = "website" | "name" | "partial_name" | "similar_name";

// Authenticated connector only. Public discovery never lists private shops.
// Custom domains still go through live ownership verification before linking.
export async function resolveConnectionMerchant(
  connectionId: string,
  merchant: string,
) {
  const label = opportunityLabel(merchant);
  if (!label) return null;
  let host: string | null = null;
  try {
    host = lookupHost(label);
  } catch {
    /* a business name */
  }
  if (host) {
    const store = await resolveMerchant(host);
    if (store)
      return {
        shop: store.shop,
        name: store.name,
        primaryDomain: store.domain || store.shop,
      };
  }
  if (looksLikeWebsite(label)) return null;
  const links = await prisma.agentStoreLink.findMany({
    where: { connectionId },
    select: { shop: true },
  });
  if (!links.length) return null;
  const matches = await prisma.merchantDirectory.findMany({
    where: {
      shop: { in: links.map((l) => l.shop) },
      name: { equals: label, mode: "insensitive" },
    },
    select: { shop: true, name: true, primaryDomain: true },
  });
  if (!matches.length) return null;
  const active = await installedStores(matches.map((m) => m.shop));
  const eligible = matches.filter((m) => active.has(m.shop));
  if (eligible.length > 1)
    throw new ShopperError(
      "Several linked stores have that name. Ask for the exact website on the receipt.",
    );
  return eligible[0] ?? null;
}

export async function findConnectionStore(
  connectionId: string,
  merchant: string,
) {
  const match = await resolveConnectionMerchant(connectionId, merchant);
  if (!match) return findStore(merchant);
  return {
    status: "matched",
    selectionRequired: false,
    returnSubmitted: false,
    refundSubmitted: false,
    merchants: [
      {
        shop: match.shop,
        name: merchantLabel(match.name),
        domain: publicWebsite(match.primaryDomain),
        returnPage: null,
      },
    ],
    nextStep:
      "Continue with the exact shop key. Access to purchases requires a verified link.",
  };
}

// Broader than lookupMerchant's exact matching: partial business names, exact
// domains, and, when nothing else matches, similar spellings, across every
// listed, currently installed store. It only finds candidates; resolving the
// store for a return still requires an exact match.
export async function searchPublishedMerchants(query: string, limit = 20) {
  const text = query.normalize("NFKC").trim().replace(/\s+/g, " ");
  if (!text || text.length > 120 || !opportunityLabel(text)) return [];
  let host: string | null = null;
  try {
    host = lookupHost(text);
  } catch {
    /* A business name need not be a domain. */
  }
  const select = { shop: true, name: true, primaryDomain: true } as const;
  const hosts = host ? websiteHosts(host) : [];
  const exactProfiles = await prisma.merchantDirectory.findMany({
    where: {
      ...publishedDirectory,
      OR: [
        { aliases: { has: normalizeMerchantName(text) } },
        { name: { equals: text, mode: "insensitive" } },
        ...(host ? [{ shop: host }, { primaryDomain: { in: hosts } }] : []),
      ],
    },
    select,
    orderBy: { shop: "asc" },
    take: 100,
  });
  let profiles: Array<{
    shop: string;
    name: string;
    primaryDomain: string;
    matchedBy: MatchedBy;
  }> = (
    exactProfiles.length || host || text.length < 2
      ? exactProfiles
      : await prisma.merchantDirectory.findMany({
          where: {
            ...publishedDirectory,
            OR: [
              { name: { contains: text, mode: "insensitive" } },
              { aliases: { has: normalizeMerchantName(text) } },
              ...(host ? [{ shop: host }, { primaryDomain: host }] : []),
            ],
          },
          orderBy: { name: "asc" },
          take: 100,
          select,
        })
  ).map((profile) => ({
    ...profile,
    matchedBy:
      host && (profile.shop === host || hosts.includes(profile.primaryDomain))
        ? ("website" as const)
        : normalizeMerchantName(profile.name) === normalizeMerchantName(text)
          ? ("name" as const)
          : ("partial_name" as const),
  }));
  // A website names exactly one store, so it wins over any name that happens
  // to contain the same words.
  if (profiles.some((profile) => profile.matchedBy === "website"))
    profiles = profiles.filter((profile) => profile.matchedBy === "website");
  if (!profiles.length && !host && text.length >= 3) {
    let cursor: string | undefined;
    do {
      const page: Array<{
        shop: string;
        name: string;
        primaryDomain: string;
        aliases: string[];
      }> = await prisma.merchantDirectory.findMany({
        where: publishedDirectory,
        orderBy: { shop: "asc" },
        take: 500,
        ...(cursor ? { cursor: { shop: cursor }, skip: 1 } : {}),
        select: { ...select, aliases: true },
      });
      for (const profile of page) {
        if (
          similarMerchantName(text, profile.name) ||
          profile.aliases?.some((alias) => similarMerchantName(text, alias))
        ) {
          const { shop, name, primaryDomain } = profile;
          profiles.push({
            shop,
            name,
            primaryDomain,
            matchedBy: "similar_name",
          });
        }
      }
      cursor = page.length === 500 ? page.at(-1)?.shop : undefined;
    } while (cursor && profiles.length < 100);
  }
  if (!profiles.length) return [];
  const installed = await installedStores(
    profiles.map((profile) => profile.shop),
  );
  const active = profiles.filter((profile) => installed.has(profile.shop));
  // Exact names win over broader name matches. Multiple exact names still
  // need the shopper to choose a website.
  const exact = active.filter(
    ({ matchedBy }) => matchedBy === "website" || matchedBy === "name",
  );
  return (exact.length ? exact : active).slice(0, limit);
}

// Discovery only selects a unique exact match. Other results require a
// shopper's choice without checking personal orders across candidate stores.
export async function findStore(
  query: string,
  options: { recordFailure?: boolean } = {},
) {
  const label = opportunityLabel(query);
  if (!label)
    return {
      ...stoppedDiscovery,
      status: "invalid_query" as const,
      nextStep:
        "Ask for only the store name or website. No search was performed.",
      merchants: [],
      message: "Search with only a business name or store website.",
    };
  const found = await searchPublishedMerchants(label);
  if (!found.length) {
    if (options.recordFailure !== false)
      await noteUnresolvedMerchant(label, "lookup", randomUUID());
    return { ...stoppedDiscovery, status: "not_found" as const, merchants: [] };
  }
  const needsConfirmation =
    found.length > 1 ||
    namedLikeWebsite(label, found[0]) ||
    found.some(
      ({ matchedBy }) =>
        matchedBy === "similar_name" || matchedBy === "partial_name",
    );
  const merchants = found.map(({ name, shop, primaryDomain, matchedBy }) => ({
    name: merchantLabel(name),
    shop,
    domain: publicWebsite(primaryDomain),
    returnPage: appOrigin() + merchantProfilePath(shop),
    matchedBy,
  }));
  const outcome = { returnSubmitted: false, refundSubmitted: false };
  if (needsConfirmation) {
    return {
      ...outcome,
      merchants,
      status:
        merchants.length === 1
          ? ("confirm_merchant" as const)
          : ("multiple_matches" as const),
      selectionRequired: true,
      question: merchantClarificationQuestion(merchants),
      nextStep: askFirst,
    };
  }
  return {
    ...outcome,
    merchants,
    status: "matched" as const,
    selectionRequired: false,
    nextStep:
      "Only one store matches, so go ahead with it without asking the customer to confirm. Mention its name and website so they can correct you. Then continue with its domain.",
  };
}

export function merchantClarificationQuestion(
  merchants: Array<{ name: string; domain: string | null }>,
) {
  const labels = merchants.map(({ name, domain }) =>
    domain ? `${merchantLabel(name)} (${domain})` : merchantLabel(name),
  );
  return labels.length === 1
    ? `Did you mean ${labels[0]}?`
    : `Which store did you buy from: ${labels.join("; ")}?`;
}

// A human handoff never opens a store connection or reads the shopper's
// purchases. Don't reuse automatic discovery's links or "continue" instructions.
export async function manualReviewHandoff(merchant: string) {
  const result = await findStore(merchant, { recordFailure: false });
  const shop = result.status === "matched" ? result.merchants[0].shop : null;
  const manualReviewUrl =
    shop && /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)
      ? `${appOrigin()}/manual-return/${shop}`
      : null;
  return {
    manualReview: true,
    manualReviewUrl,
    manualReviewUrlPurpose: manualReviewUrl ? "instructions_only" : null,
    submissionAvailable: false,
    merchantContacted: false,
    returnSubmitted: false,
    refundSubmitted: false,
    nextStep:
      "Tell the shopper to contact the store directly using the support details on their receipt or order confirmation, or the store's Contact or Help page." +
      (manualReviewUrl
        ? " Label the link 'How to contact the store'. It is instructions only: there is no form and the shopper cannot submit a request through that link."
        : " Do not guess a store or invent a link.") +
      " No message was sent. Stop here: do not connect, look up orders, quote or submit.",
  };
}
