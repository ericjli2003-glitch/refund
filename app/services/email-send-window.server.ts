import prisma from "../db.server";
import { customerIdentityHashes } from "./customer-security.server";

const HOUR = 3_600_000;

// Aliases may share a delivery budget. Never use this for identity or orders.
export function deliveryAddress(email: string) {
  const [local, domain] = email.toLowerCase().split("@");
  const base = local.split("+")[0];
  return domain === "gmail.com" || domain === "googlemail.com"
    ? `${base.replaceAll(".", "")}@gmail.com`
    : `${base}@${domain}`;
}

type Source = { requestId: string } | { connectionId: string; shop: string };
class LimitReached extends Error {
  constructor(readonly reason: "cooldown" | "limit") {
    super(reason);
  }
}

// ON CONFLICT UPDATE locks each bucket through commit. Every writer takes
// locks in the same order, including keys from a rolling deploy. Charge
// before delivery, even on a lost reply. No network calls under lock.
export async function reserveEmail(email: string, source: Source, now: number) {
  if (/@gooper\.io\.?$/i.test(email.trim())) return "blocked" as const;
  const address = deliveryAddress(email);
  const budgets: Array<[string, number, number?]> = [[`address:${address}`, 5]];
  if ("requestId" in source)
    budgets.push(
      [`consent:${address}`, 5, 30_000],
      [`flow:${source.requestId}`, 8],
    );
  else
    budgets.push(
      [`shop:${source.shop}:${address}`, 3],
      [`connection:${source.connectionId}`, 10],
    );

  const buckets = budgets.map(([name, limit, cooldown]) => ({
    keys: customerIdentityHashes(`email-send:${name}`),
    limit,
    cooldown,
  }));
  const keys = buckets.flatMap((bucket) => bucket.keys).sort();
  try {
    await prisma.$transaction(async (tx) => {
      const windows = new Map<string, Date[]>();
      for (const key of keys) {
        // Keep the upsert native (one unique key, no nested reads/writes).
        const window = await tx.emailSendWindow.upsert({
          where: { key },
          create: { key, sentAt: [], expiresAt: new Date(now + HOUR) },
          update: { key },
        });
        windows.set(
          key,
          window.sentAt.filter((date) => date.getTime() > now - HOUR),
        );
      }
      for (const { keys: hashes, limit, cooldown } of buckets) {
        const recent = hashes.flatMap((key) => windows.get(key)!);
        if (recent.length >= limit) throw new LimitReached("limit");
        if (cooldown && recent.some((date) => now - date.getTime() < cooldown))
          throw new LimitReached("cooldown");
        const key = hashes[0];
        const sentAt = [...windows.get(key)!, new Date(now)];
        await tx.emailSendWindow.update({
          where: { key },
          data: {
            sentAt,
            expiresAt: new Date(Math.max(...sentAt.map(Number)) + HOUR),
          },
        });
      }
    });
    // After a definitive refusal, release the address but not the caller, or one
    // connection could call the provider without limit.
    const charged = buckets
      .filter((_, i) => !/^(?:flow|connection):/.test(budgets[i][0]))
      .map((b) => b.keys[0])
      .sort();
    return async () => {
      await prisma.$transaction(async (tx) => {
        for (const key of charged) {
          const [row] = await tx.$queryRaw<
            { sentAt: Date[] }[]
          >`SELECT "sentAt" FROM "EmailSendWindow" WHERE "key"=${key} FOR UPDATE`;
          const index =
            row?.sentAt.findIndex((date) => date.getTime() === now) ?? -1;
          if (index < 0) continue;
          row.sentAt.splice(index, 1);
          await tx.emailSendWindow.update({
            where: { key },
            data: { sentAt: row.sentAt },
          });
        }
      });
    };
  } catch (error) {
    if (error instanceof LimitReached) return error.reason;
    throw error;
  }
}
