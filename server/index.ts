import express from "express";
import { createRequestHandler } from "@react-router/express";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createOAuthRouter } from "./oauth";
import { createPublicRateLimiter, trustedProxyHops } from "./public-rate-limit";
import { startPostageQueue } from "../app/services/postage.server";
import { startMerchantMaintenance } from "../app/services/merchant-maintenance.server";

const app = express();
app.disable("x-powered-by");
// SHOPIFY_APP_URL must be HTTPS, so browsers should never fall back to HTTP.
app.use((_req, res, next) => {
  res.set("Strict-Transport-Security", "max-age=31536000");
  next();
});
// Render terminates HTTPS at its reverse proxy; URLs come from SHOPIFY_APP_URL,
// never from Host/forwarded headers. One trusted hop is used for rate limiting.
app.set("trust proxy", trustedProxyHops());
// Check declared lengths before routing or allocating a body. Shopify
// webhooks may carry full orders. Public form bodies need far less room.
const maxBytes = (path: string) =>
  /^\/webhooks(?:\/|$)/i.test(path) ? 5 * 1024 * 1024 : 256 * 1024;
app.use((req, res, next) => {
  if (Number(req.headers["content-length"]) > maxBytes(req.path)) {
    res.set("Connection", "close").status(413).end();
    return;
  }
  next();
});
app.use(createPublicRateLimiter());
app.use(createOAuthRouter());
process.env.REFUND_OAUTH_HTTP_READY = "1";
app.use(
  "/assets",
  express.static("build/client/assets", { immutable: true, maxAge: "1y" }),
);
app.use(express.static("build/client", { maxAge: "1h" }));
const buildUrl = pathToFileURL(resolve("build/server/index.js")).href;
// Count streamed bodies immediately before the synchronous request adapter.
// Do not parse or reserialize bytes covered by webhook signatures.
app.all(
  "*",
  (req, res, next) => {
    if (req.headers["transfer-encoding"]) {
      const limit = maxBytes(req.path);
      let bytes = 0;
      req.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes <= limit) return;
        req.pause();
        if (!res.headersSent) res.set("Connection", "close").status(413).end();
        else res.destroy();
      });
    }
    next();
  },
  createRequestHandler({
    build: () => import(buildUrl),
    mode: process.env.NODE_ENV,
  }),
);
app.use(((error, _req, res, _next) => {
  void _next; // Express identifies error handlers by their four-argument signature.
  const status = error?.status === 413 ? 413 : 500;
  res
    .status(status)
    .set("Cache-Control", "no-store")
    .json({ error: status === 413 ? "request_too_large" : "server_error" });
}) as express.ErrorRequestHandler);
app.listen(Number(process.env.PORT || 3000), "0.0.0.0", () => {
  console.log("Gooper.io HTTP server ready");
  startMerchantMaintenance();
  startPostageQueue();
});
