import { AsyncLocalStorage } from "node:async_hooks";
import type { Session } from "@shopify/shopify-app-react-router/server";

// Observe only background Admin context creation. Never retain session data
// here or log SDK errors (which can contain request or response bodies).
type Attempt = {
  phase:
    | "load"
    | "missing_session"
    | "current"
    | "missing_refresh_token"
    | "refresh"
    | "store"
    | "store_failed"
    | "refreshed";
  refreshExpired?: boolean;
};
const attempts = new AsyncLocalStorage<Attempt>();

export function observeOfflineLoad(session?: Session) {
  const attempt = attempts.getStore();
  if (!attempt) return;
  // Mirror the React Router SDK's ensureOfflineTokenIsNotExpired threshold
  // for diagnostics only. The SDK still owns refresh and rotation.
  if (!session) attempt.phase = "missing_session";
  else if (!session.isExpired(5 * 60_000)) attempt.phase = "current";
  else if (!session.refreshToken) attempt.phase = "missing_refresh_token";
  else {
    attempt.phase = "refresh";
    if (session.refreshTokenExpires)
      attempt.refreshExpired =
        session.refreshTokenExpires.getTime() <= Date.now();
  }
}

export async function observeOfflineStore(save: () => Promise<boolean>) {
  const attempt = attempts.getStore();
  if (!attempt) return save();
  attempt.phase = "store";
  const saved = await save();
  attempt.phase = saved ? "refreshed" : "store_failed";
  return saved;
}

export function diagnoseOfflineAdmin<T>(admin: (shop: string) => Promise<T>) {
  return (shop: string) =>
    attempts.run({ phase: "load" }, async () => {
      const attempt = attempts.getStore()!;
      try {
        const result = await admin(shop);
        if (attempt.phase === "refreshed")
          console.info("Shopify offline token", { outcome: "refreshed" });
        else if (
          attempt.phase === "missing_refresh_token" ||
          attempt.phase === "store_failed"
        )
          console.warn("Shopify offline token", { outcome: attempt.phase });
        return result;
      } catch (error) {
        const outcome =
          attempt.phase === "missing_session"
            ? "missing_session"
            : attempt.phase === "store"
              ? "store_failed"
              : attempt.phase === "load"
                ? "load_failed"
                : attempt.phase === "refresh"
                  ? "refresh_failed"
                  : "admin_failed";
        console.warn("Shopify offline token", {
          outcome,
          refreshExpired: attempt.refreshExpired,
        });
        throw error;
      }
    });
}
