import type { LoaderFunctionArgs } from "react-router";

import prisma from "../db.server";
import { recordAccess } from "../services/access-log.server";
import { privateHeaders } from "../services/customer-security.server";
import { authenticate } from "../shopify.server";

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const privacyRequest = await prisma.privacyRequest.findFirst({
    where: { id: params.requestId, shop: session.shop },
  });
  if (!privacyRequest) {
    throw new Response("Privacy request not found.", { status: 404 });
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

  const safeRequestId = privacyRequest.id.replace(/[^a-zA-Z0-9-]/g, "");

  return Response.json(
    {
      requestId: privacyRequest.id,
      type: privacyRequest.type,
      createdAt: privacyRequest.createdAt,
      customerData: privacyRequest.reportData,
    },
    {
      headers: {
        ...privateHeaders,
        "Content-Disposition": `attachment; filename="privacy-request-${safeRequestId}.json"`,
      },
    },
  );
};
