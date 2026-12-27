import { ShopperError } from "./shopper-error.server";

export type AdminGraphql = {
  graphql: (
    query: string,
    options?: { variables?: Record<string, unknown> },
  ) => Promise<Response>;
};

export class ShopifyThrottleError extends ShopperError {
  constructor() {
    super(
      "Shopify is temporarily busy. Check the return status before retrying in a minute.",
    );
  }
}

type GraphError = { message?: string; extensions?: { code?: string } };
type Payload<T> = {
  data?: T;
  errors?: GraphError[];
  extensions?: {
    cost?: {
      requestedQueryCost: number;
      throttleStatus?: { currentlyAvailable: number; restoreRate: number };
    };
  };
};

export async function adminData<T>(
  admin: AdminGraphql,
  query: string,
  variables: Record<string, unknown>,
  failure: string,
) {
  // Retry only an explicit read. A lost mutation reply requires reconciliation.
  const read = /^query\b/.test(query.replace(/^\s*#[^\n]*/gm, "").trimStart());
  for (let attempt = 0; ; attempt++) {
    let result: Payload<T> = {};
    let response: Response | undefined;
    try {
      response = await admin.graphql(query, { variables });
      if (response.status !== 429)
        result = (await response.json()) as Payload<T>;
    } catch (error) {
      const e = error as {
        message?: string;
        response?: Response;
        code?: number;
        body?: { errors?: { graphQLErrors?: GraphError[] } | GraphError[] };
      };
      const errors = e?.body?.errors;
      response = e?.response;
      if (
        response?.status !== 429 &&
        e?.code !== 429 &&
        !/^(?:Throttled|Too Many Requests)\b/i.test(e?.message ?? "") &&
        !(Array.isArray(errors) ? errors : errors?.graphQLErrors)?.some(
          throttled,
        )
      )
        throw error;
      result = { errors: [{ message: "Throttled" }] };
    }
    if (response?.status !== 429 && !result.errors?.some(throttled)) {
      if (response?.ok === false || !result.data || result.errors?.length)
        throw new Error(
          result.errors?.map((e) => e.message).join("; ") || failure,
        );
      return result.data;
    }
    // Data beside a throttle means the operation ran (as customer-account does).
    if (!read && result.data) throw new Error(failure);
    const cost = result.extensions?.cost;
    const bucket = cost?.throttleStatus;
    const delay = Math.max(
      250 * 2 ** attempt,
      Number(response?.headers?.get("retry-after")) * 1000 || 0,
      cost && bucket
        ? (1000 * (cost.requestedQueryCost - bucket.currentlyAvailable)) /
            bucket.restoreRate
        : 0,
    );
    if (!read || attempt >= 2 || !Number.isFinite(delay) || delay > 2500)
      throw new ShopifyThrottleError();
    await new Promise((resolve) => setTimeout(resolve, Math.ceil(delay)));
  }
}
function throttled(error: GraphError) {
  return (
    error.extensions?.code === "THROTTLED" ||
    /^Throttled\b/i.test(error.message ?? "")
  );
}

export async function adminFor(shop: string): Promise<AdminGraphql> {
  const { unauthenticated } = await import("../shopify.server");
  return (await unauthenticated.admin(shop)).admin;
}

export const hasScope = (granted: string | null | undefined, scope: string) =>
  Boolean(
    granted
      ?.split(",")
      .map((value) => value.trim())
      .includes(scope),
  );
