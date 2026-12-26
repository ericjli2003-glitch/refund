import prisma from "../db.server";
import { type AdminGraphql, adminData } from "./shopify-admin.server";
import { orderRefunds, recordRefund } from "./shopify-refund-recovery.server";

const pageSize = 10;
export async function returnPage(shop: string, archived: boolean, url: URL) {
  const page = Math.min(
    1000000,
    Math.max(1, Math.floor(Number(url.searchParams.get("page")) || 1)),
  );
  const q = (url.searchParams.get("q") || "").trim().slice(0, 100);
  const ids = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM "AgentReturn" WHERE shop=${shop} AND ("archivedAt" IS NOT NULL)=${archived}
      AND strpos(lower(concat_ws(' ', "orderName","orderId","returnId","refundId",status)),lower(${q}))>0
    ORDER BY CASE
      WHEN status='RESOLVED' THEN 3
      WHEN status IN ('NEEDS_ATTENTION','NOT_SUBMITTED') THEN 0
      WHEN status='AWAITING_ITEM' OR "refundStatus"='PENDING'
        OR (status IN ('REFUND_SUBMITTED','REFUND_RECORDED') AND "itemReceivedAt" IS NULL AND "refundTiming"='IMMEDIATE')
        OR (status IN ('IN_PROGRESS','RETURN_OPEN','RETURN_REQUESTED','RECEIVING','RETRYING') AND "updatedAt" < NOW()-interval '5 minutes') THEN 1
      ELSE 2 END, "createdAt" DESC,id DESC
    LIMIT ${pageSize + 1} OFFSET ${(page - 1) * pageSize}`;
  const pageIds = ids.slice(0, pageSize).map((row) => row.id);
  const rows = await prisma.agentReturn.findMany({
    where: {
      shop,
      id: { in: pageIds },
      archivedAt: archived ? { not: null } : null,
    },
    select: {
      id: true,
      orderId: true,
      orderName: true,
      createdAt: true,
      updatedAt: true,
      status: true,
      returnId: true,
      refundAttemptedAt: true,
      refundId: true,
      refundStatus: true,
      amount: true,
      currencyCode: true,
      failureReason: true,
      refundTiming: true,
      itemReceivedAt: true,
      archivedAt: true,
      requestedLineItems: true,
      returnStatus: true,
    },
  });
  rows.sort((a, b) => pageIds.indexOf(a.id) - pageIds.indexOf(b.id));
  const link = (n: number) =>
    "/app?" +
    new URLSearchParams({ page: String(n), q, archived: archived ? "1" : "0" });
  return {
    rows,
    paging: {
      q,
      page,
      previous: page > 1 ? link(page - 1) : null,
      next: ids.length > pageSize ? link(page + 1) : null,
    },
  };
}

type Row = Awaited<ReturnType<typeof returnPage>>["rows"][number];
type Order = {
  id: string;
  customer: { displayName: string } | null;
  lineItems: { nodes: { id: string; name: string }[] };
};
export async function describeRows(admin: AdminGraphql, rows: Row[]) {
  const ids = [...new Set(rows.map((r) => r.orderId))];
  const orders = ids.length
    ? await adminData<{ nodes: (Order | null)[] }>(
        admin,
        `#graphql
    query DashboardOrders($ids:[ID!]!) {
      nodes(ids:$ids) { ... on Order { id customer { displayName } lineItems(first:50) { nodes { id name } } } }
    }`,
        { ids },
        "Order details unavailable",
      )
        .then((d) => d.nodes ?? [])
        .catch(() => [])
    : [];
  return Promise.all(
    rows.map(async (row) => {
      const { requestedLineItems, ...summary } = row;
      const order = orders.find((o) => o?.id === row.orderId);
      const products = Array.isArray(requestedLineItems)
        ? requestedLineItems.map((line) => {
            const item = line as {
              lineItemId?: string;
              quantity?: number;
            } | null;
            const label = order?.lineItems?.nodes.find(
              (n) => n.id === item?.lineItemId,
            )?.name;
            return (
              (item?.quantity ?? "?") +
              " × " +
              (label ||
                "Item " + (item?.lineItemId?.split("/").pop() || "unavailable"))
            );
          })
        : [];
      if (
        row.refundId &&
        row.refundStatus === "PENDING" &&
        ["REFUND_SUBMITTED", "REFUND_RECORDED"].includes(row.status)
      ) {
        try {
          const refund = (await orderRefunds(admin, row.orderId)).find(
            (f) => f.id === row.refundId && f.return?.id === row.returnId,
          );
          if (
            refund &&
            !refund.transactions.nodes.some((t) => t.status === "PENDING")
          ) {
            const saved = await recordRefund(row.id, refund, row);
            if (saved) {
              summary.status = saved.status;
              summary.refundStatus = saved.refundStatus;
              summary.failureReason = saved.failureReason;
            }
          }
        } catch {
          /* Keep the recorded state if Shopify is unavailable. */
        }
      }
      return {
        ...summary,
        products,
        customer: order?.customer?.displayName || "Customer unavailable",
      };
    }),
  );
}
