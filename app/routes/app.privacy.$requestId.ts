import type { LoaderFunctionArgs } from "react-router";

import prisma from "../db.server";
import { recordAccess } from "../services/access-log.server";
import { privateHeaders } from "../services/customer-security.server";
import { authenticate } from "../shopify.server";

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const notFound = () =>
    new Response("Privacy request not found.", {
      status: 404,
      headers: privateHeaders,
    });
  if (!params.requestId) throw notFound();
  const privacyRequest = await prisma.privacyRequest.findFirst({
    where: { id: params.requestId, shop: session.shop, status: "PENDING" },
  });
  if (!privacyRequest) {
    throw notFound();
  }

  await recordAccess({
    shop: session.shop,
    actor: "MERCHANT",
    source: "ADMIN",
    action: "EXPORT_PRIVACY_REQUEST",
    subjectHash: privacyRequest.customerSubjectHash,
    resource: privacyRequest.id,
    recordCount: 1,
  });

  // Reports saved before shop scoping may include confirmation metadata
  // from another store or from the shopper's independent connection setup.
  const report = privacyRequest.reportData;
  if (
    report &&
    typeof report === "object" &&
    !Array.isArray(report) &&
    Array.isArray(report.assistantConfirmedEmails)
  ) {
    report.assistantConfirmedEmails = report.assistantConfirmedEmails.filter(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        !Array.isArray(entry) &&
        entry.confirmedIn === "chat about this store",
    );
  }

  const safeRequestId = privacyRequest.id.replace(/[^a-zA-Z0-9-]/g, "");

  return Response.json(
    {
      requestId: privacyRequest.id,
      type: privacyRequest.type,
      createdAt: privacyRequest.createdAt,
      customerData: report,
    },
    {
      headers: {
        ...privateHeaders,
        "Content-Disposition": `attachment; filename="privacy-request-${safeRequestId}.json"`,
      },
    },
  );
};
