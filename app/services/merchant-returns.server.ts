import { errorForLog } from "./shopper-error.server";
import prisma from "../db.server";
import { type AdminGraphql, adminData } from "./shopify-admin.server";
import { orderRefunds, recordRefund } from "./shopify-refund-recovery.server";

const pageSize = 10;
export async function returnPage(shop: string, archived: boolean, url: URL) {
  const page = Math.min(
    1000000,
    Math.max(1, Math.floor(Number(url.searchParams.get("page")) || 1)),
  );
  const q = (url.searchParams.get("q") || "")
    .replace(/\0/g, "")
    .trim()
    .slice(0, 100);
  // Next continues after the last row shown, so rows that finish meanwhile skip nothing.
  const [, rank = "", ms = "0", last = ""] =
    /^([0-3])_(\d{1,13})_([\w-]+)$/.exec(url.searchParams.get("after") || "") ??
    [];
  const ids = await prisma.$queryRaw<
    { id: string; rank: number; createdAt: Date }[]
  >`
    SELECT id, rank, "createdAt" FROM (SELECT id, "createdAt", CASE
      WHEN status='RESOLVED' THEN 3
      WHEN status='NEEDS_ATTENTION' OR (status IN ('REFUND_SUBMITTED','REFUND_RECORDED') AND "failureReason" IS NOT NULL AND "refundStatus" IS NOT NULL)
        OR (status IN ('IN_PROGRESS','RETURN_OPEN','RETURN_REQUESTED','RECEIVING','RETRYING') AND "updatedAt" <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - interval '5 minutes') THEN 0
      WHEN status='AWAITING_ITEM' OR "refundStatus"='PENDING'
        OR (status IN ('REFUND_SUBMITTED','REFUND_RECORDED') AND "itemReceivedAt" IS NULL AND "refundTiming"='IMMEDIATE') THEN 1
      ELSE 2 END AS rank FROM "AgentReturn" WHERE shop=${shop} AND ("archivedAt" IS NOT NULL)=${archived}
      AND strpos(lower(concat_ws(' ', "orderName","orderId","returnId","refundId",status)),lower(${q}))>0) listed
    WHERE ${rank}='' OR rank::text > ${rank}
      OR (rank::text = ${rank} AND ("createdAt",id) < (${new Date(+ms).toISOString()}::timestamp,${last}))
    ORDER BY rank, "createdAt" DESC,id DESC
    LIMIT ${pageSize + 1} OFFSET ${rank ? 0 : (page - 1) * pageSize}`;
  const end = ids.slice(0, pageSize).at(-1);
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
  const link = (n: number, after = "") =>
    "/app?" +
    new URLSearchParams({
      page: String(n),
      q,
      archived: archived ? "1" : "0",
      ...(after && { after }),
    });
  return {
    rows,
    paging: {
      q,
      page,
      previous: page > 1 ? link(page - 1) : null,
      next:
        ids.length > pageSize && end
          ? link(page + 1, `${end.rank}_${end.createdAt.getTime()}_${end.id}`)
          : null,
    },
  };
}

type Row = Awaited<ReturnType<typeof returnPage>>["rows"][number];
type Order = {
  id: string;
  createdAt?: string;
  lineItems: { nodes: { id: string; name: string }[] };
};
export async function describeRows(admin: AdminGraphql, rows: Row[]) {
  const ids = [...new Set(rows.map((r) => r.orderId))];
  const orders = ids.length
    ? await adminData<{ nodes: (Order | null)[] }>(
        admin,
        `#graphql
    query DashboardOrders($ids:[ID!]!) {
      nodes(ids:$ids) { ... on Order { id createdAt lineItems(first:50) { nodes { id name } } } }
    }`,
        { ids },
        "Order details unavailable",
      )
        .then((d) => d.nodes ?? [])
        .catch((error) => {
          console.warn("dashboard_items_unavailable", errorForLog(error));
          return [];
        })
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
        ["PENDING", "UNKNOWN"].includes(row.refundStatus ?? "") &&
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
        // Without read_all_orders Shopify hides the order 60 days after it was placed.
        receiveBy:
          row.status === "AWAITING_ITEM" && order?.createdAt
            ? new Date(
                Date.parse(order.createdAt) + 60 * 86_400_000,
              ).toISOString()
            : null,
        products,
      };
    }),
  );
}
