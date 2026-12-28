import { refundLimits } from "../refund-limits";
import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import { adminData } from "./shopify-admin.server";
import prisma from "../db.server";
import { publishedDirectory } from "./directory-visibility.server";
import { normalizeShopDomain } from "./customer-account.server";
import {
  installedStores,
  isWixStore,
  publicWebsite,
  storeInstallation,
} from "./store-platform.server";

export const normalizeMerchantName = (value: string) =>
  value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
export const merchantProfilePath = (shop: string) =>
  `/stores/${encodeURIComponent(shop)}`;

// Only published profiles with a current installation are searchable. Names are
// hints for navigation; they never authorize access to customer information.
export async function findPublishedMerchants(query = "", page?: number) {
  const name = normalizeMerchantName(query);
  if (name.length > 120) return [];
  let domain: string | null = null;
  try {
    domain = lookupHost(query);
  } catch {
    /* A business name need not be a domain. */
  }
  const profiles = await prisma.merchantDirectory.findMany({
    where: {
      ...publishedDirectory,
      ...(name
        ? {
            OR: [
              { aliases: { has: name } },
              { name: { equals: name, mode: "insensitive" } },
              ...(domain
                ? [
                    { shop: domain },
                    { primaryDomain: { in: websiteHosts(domain) } },
                  ]
                : []),
            ],
          }
        : {}),
    },
    orderBy: { shop: "asc" },
    ...(page !== undefined ? { take: 100, skip: page * 100 } : {}),
    select: {
      shop: true,
      name: true,
      primaryDomain: true,
      aliases: true,
      verifiedAt: true,
    },
  });
  if (!profiles.length) return [];
  const shops = await installedStores(profiles.map((profile) => profile.shop));
  // The website's own store wins, even uninstalled: a name never stands in for it.
  const owners = profiles.filter((profile) => ownsWebsite(profile, domain));
  return (owners.length ? owners : profiles).filter((profile) =>
    shops.has(profile.shop),
  );
}

export const ownsWebsite = (
  profile: { shop: string; primaryDomain: string },
  host: string | null,
) =>
  host !== null &&
  (profile.shop === host || websiteHosts(host).includes(profile.primaryDomain));

// Normalize a typed website for lookup only. Never fetch the supplied URL.
export const lookupHost = (value: string) =>
  merchantHost(value.trim().replace(/^http:\/\//i, "https://"));
// "famousbrand.com" is a website; "J.Crew" and "Dr.Martens" are names.
export const looksLikeWebsite = (value: string) =>
  /^(?:https?:\/\/|www\.)|^\S+\.(?:com|net|org|shop|store|online|site|[a-z]{2})\.?\/?$/i.test(
    value.normalize("NFKC").trim(),
  );
export function websiteHosts(host: string) {
  if (/(?:^|\.)(?:myshopify|wixsite)\.com$/.test(host)) return [host];
  return [host, host.startsWith("www.") ? host.slice(4) : "www." + host];
}

export function merchantHost(value: string) {
  const input = value.trim();
  if (!input || input.length > 2048 || /[\s\\]/.test(input))
    throw new Error("Enter the store's website address.");
  const url = new URL(input.includes("://") ? input : `https://${input}`);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(
      url.hostname,
    )
  )
    throw new Error("Enter a valid HTTPS store website address.");
  return url.hostname;
}

// How long a store keeps answering to a name it has been renamed away from. A
// customer who bought before the rename searches for the name on their receipt,
// which is the old one; a store that answered to an old name forever would
// collide with whoever is called that now.
export const FORMER_NAME_RETENTION_MS = 180 * 86_400_000;

// Only a map of retired name -> ISO date survives a read. Anything else in the
// column is treated as absent rather than trusted.
function readFormerAliases(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(
      ([alias, retiredAt]) =>
        typeof alias === "string" &&
        typeof retiredAt === "string" &&
        !Number.isNaN(Date.parse(retiredAt)),
    ),
  ) as Record<string, string>;
}

// Names the store has now, plus names it used to have and has not yet outlived.
export function mergeFormerAliases(
  current: string[],
  storedAliases: string[],
  storedFormerAliases: unknown,
  now = new Date(),
) {
  const live = new Set(current);
  const former = readFormerAliases(storedFormerAliases);
  // A name that has just stopped being current starts its retention now. A name
  // already retired keeps its original date, so renaming twice cannot extend it.
  for (const alias of storedAliases)
    if (!live.has(alias) && !former[alias]) former[alias] = now.toISOString();
  // A name that became current again is no longer former.
  for (const alias of live) delete former[alias];
  const kept = Object.fromEntries(
    Object.entries(former).filter(
      ([, retiredAt]) =>
        now.getTime() - Date.parse(retiredAt) < FORMER_NAME_RETENTION_MS,
    ),
  );
  return {
    aliases: [...new Set([...current, ...Object.keys(kept)])],
    formerAliases: kept,
  };
}

export async function syncMerchantDirectory(
  shop: string,
  admin: AdminApiContext,
) {
  const { shop: info } = await adminData<{
    shop: {
      myshopifyDomain: string;
      name: string;
      currencyCode: string;
      primaryDomain: { host: string };
    };
  }>(
    admin,
    `#graphql
    query RefundMerchantDomain {
      shop { myshopifyDomain name currencyCode primaryDomain { host } }
    }
  `,
    {},
    "Could not verify the merchant's website with Shopify.",
  );
  if (!info || normalizeShopDomain(info.myshopifyDomain) !== shop)
    throw new Error("Could not verify the merchant's website with Shopify.");
  const primaryDomain = merchantHost(info.primaryDomain.host);
  const normalized = normalizeMerchantName(info.name);
  // Aliases are derived from the store's verified Shopify name only. Never
  // hand-written for a particular shop.
  const current = [...new Set([normalized, `${normalized} storefront`])];
  const stored = await prisma.merchantDirectory.findUnique({
    where: { shop },
    select: { aliases: true, formerAliases: true },
  });
  const { aliases, formerAliases } = mergeFormerAliases(
    current,
    stored?.aliases ?? [],
    stored?.formerAliases,
  );
  const data = {
    primaryDomain,
    name: info.name,
    aliases,
    formerAliases,
    verifiedAt: new Date(),
  };
  // A current, authenticated Shopify primary domain supersedes stale directory
  // mappings, including the www alias. Never reassign a platform store key.
  const hosts = websiteHosts(primaryDomain);
  const domain = hosts.length === 1 ? shop : primaryDomain;
  const profile = await prisma.$transaction(async (tx) => {
    if (domain !== shop) {
      await tx.$executeRaw`UPDATE "MerchantDirectory" SET "primaryDomain" = "shop"
        WHERE "shop" <> ${shop} AND "primaryDomain" = ANY(${hosts}::text[])
          AND "primaryDomain" <> "shop"`;
    }
    const fields = { ...data, primaryDomain: domain };
    return tx.merchantDirectory.upsert({
      where: { shop },
      create: { shop, ...fields },
      update: fields,
    });
  });
  return { ...profile, currencyCode: info.currencyCode };
}

export async function provisionMerchant(shop: string, admin: AdminApiContext) {
  const merchant = await syncMerchantDirectory(shop, admin);
  if (!/^[A-Z]{3}$/.test(merchant.currencyCode || ""))
    throw new Error("Could not determine the store currency.");
  // Reauthentication/reinstallation must never overwrite a merchant's choices.
  await prisma.storePolicy.upsert({
    where: { shop },
    create: {
      shop,
      currencyCode: merchant.currencyCode,
      maxAutoRefundAmount:refundLimits(merchant.currencyCode).initial,
      automaticRefundsEnabled: false,
    },
    update: {},
  });
  return merchant;
}

export async function resolveMerchant(value: string) {
  if (!value.trim() || value.length > 2048) return null;
  const key = value.trim().toLowerCase();
  if (isWixStore(key)) {
    const [directory, installed] = await Promise.all([
      prisma.merchantDirectory.findUnique({ where: { shop: key } }),
      storeInstallation(key),
    ]);
    if (!installed) return null;
    return {
      shop: key,
      name: directory?.name || key,
      domain: directory ? publicWebsite(directory.primaryDomain) : null,
    };
  }
  let host: string;
  try {
    host = lookupHost(value);
  } catch {
    if (
      /[@\\\p{Cc}\p{Cf}]|:\/\/|[?%_]/u.test(value) ||
      value.length > 120 ||
      looksLikeWebsite(value)
    )
      return null;
    const matches = await findPublishedMerchants(value);
    if (matches.length !== 1) return null;
    return resolveMerchant(matches[0].shop);
  }
  const canonical = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(host);
  let directory = await prisma.merchantDirectory.findUnique({
    where: canonical ? { shop: host } : { primaryDomain: host },
  });
  const alternate = websiteHosts(host)[1];
  if (!canonical && !directory && alternate)
    directory = await prisma.merchantDirectory.findUnique({
      where: { primaryDomain: alternate },
    });
  const shop = canonical ? normalizeShopDomain(host) : directory?.shop;
  if (!shop || !(await storeInstallation(shop))) return null;
  // Custom domains can change owners. Recheck against the installed shop, never
  // fetch a caller-supplied hostname or infer identity from a redirect/DNS record.
  if (!canonical && isWixStore(shop)) {
    // Loaded on use: the Wix site sync builds on this module's helpers.
    const [{ syncWixSite, WixSiteNotInstalled }, { wixApiFor }] =
      await Promise.all([
        import("./wix/wix-site.server"),
        import("./wix/wix-client.server"),
      ]);
    // A site removed while this lookup runs is simply not found.
    const current = await syncWixSite(shop, await wixApiFor(shop)).catch(
      (error: unknown) => {
        if (error instanceof WixSiteNotInstalled) return null;
        throw error;
      },
    );
    if (!current || current.primaryDomain !== directory?.primaryDomain)
      return null;
    return { shop, name: current.name, domain: current.primaryDomain };
  }
  if (!canonical) {
    const { unauthenticated } = await import("../shopify.server");
    const { admin } = await unauthenticated.admin(shop);
    const current = await syncMerchantDirectory(shop, admin);
    if (current.primaryDomain !== directory?.primaryDomain) return null;
    return { shop, name: current.name, domain: current.primaryDomain };
  }
  return { shop, name: directory?.name || shop, domain: host };
}
