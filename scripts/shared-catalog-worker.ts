import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { catalogApiGate, catalogApiResponse } from "../src/lib/stoksuzx-catalog-auth.js";
import {
  getSharedCatalogHealth,
  getSharedCatalogProduct,
  listSharedCatalogCategories,
  listSharedCatalogProducts,
  listSharedCatalogVariants,
} from "../src/lib/stoksuzx-shared-catalog.js";

const HOST = process.env.STOKSUZX_CATALOG_BIND_HOST ?? "127.0.0.1";
const PORT = Number(process.env.STOKSUZX_CATALOG_PORT ?? "14691");
const MAX_TARGET_LENGTH = 2_048;
const REQUEST_TIMEOUT_MS = 2_000;

if (HOST !== "127.0.0.1" && HOST !== "::1") throw new Error("catalog_worker_must_bind_loopback");
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) throw new Error("catalog_worker_invalid_port");
if (!process.env.STOKSUZX_SHARED_CATALOG_DB_PATH || !process.env.STOKSUZX_CATALOG_KEY_ID || !process.env.STOKSUZX_CATALOG_SECRET) {
  throw new Error("catalog_worker_configuration_missing");
}

async function send(request: IncomingMessage, response: ServerResponse, result: Response): Promise<void> {
  response.writeHead(result.status, Object.fromEntries(result.headers.entries()));
  if (request.method === "HEAD") response.end();
  else response.end(Buffer.from(await result.arrayBuffer()));
}

async function respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const bodyLength = Number(request.headers["content-length"] ?? 0);
  if (request.headers["transfer-encoding"] || !Number.isFinite(bodyLength) || bodyLength !== 0) {
    response.writeHead(400, { "Connection": "close", "Cache-Control": "no-store" });
    response.end();
    request.destroy();
    return;
  }
  if (!request.url || request.url.length > MAX_TARGET_LENGTH || !request.url.startsWith("/v1/shared-catalog/")) {
    await send(request, response, catalogApiResponse({ error: "not_found" }, 404));
    return;
  }
  const header = (name: string): string => {
    const value = request.headers[name];
    return Array.isArray(value) ? value.join(",") : value ?? "";
  };
  const headers = new Headers({
    "x-catalog-key-id": header("x-catalog-key-id"),
    "x-catalog-timestamp": header("x-catalog-timestamp"),
    "x-catalog-signature": header("x-catalog-signature"),
  });
  const url = `http://${HOST}:${PORT}${request.url}`;
  const fetchRequest = new Request(url, { method: request.method ?? "GET", headers });
  const authorization = catalogApiGate.authorize(fetchRequest);
  if (!authorization.ok) {
    await send(request, response, catalogApiResponse({ error: authorization.code }, authorization.status));
    return;
  }
  if (!catalogApiGate.enter()) {
    await send(request, response, catalogApiResponse({ error: "catalog_busy" }, 503));
    return;
  }
  try {
    const parsed = new URL(request.url, url);
    let result: Response;
    if (parsed.pathname === "/v1/shared-catalog/health") {
      await getSharedCatalogHealth();
      result = catalogApiResponse({ status: "ok", service: "shared-catalog", readonly: true });
    } else if (parsed.pathname === "/v1/shared-catalog/categories") {
      result = catalogApiResponse({ items: await listSharedCatalogCategories(parsed.searchParams.get("limit")) });
    } else if (parsed.pathname === "/v1/shared-catalog/products") {
      result = catalogApiResponse(await listSharedCatalogProducts(parsed.searchParams));
    } else {
      const match = parsed.pathname.match(/^\/v1\/shared-catalog\/products\/([^/]+)(?:\/(variants))?$/);
      if (!match) result = catalogApiResponse({ error: "not_found" }, 404);
      else {
        let productId: string;
        try { productId = decodeURIComponent(match[1] ?? ""); } catch { productId = ""; }
        if (!productId || productId.includes("/") || productId.includes("\\")) result = catalogApiResponse({ error: "not_found" }, 404);
        else if (match[2]) {
          const variants = await listSharedCatalogVariants(productId, parsed.searchParams);
          result = variants ? catalogApiResponse(variants) : catalogApiResponse({ error: "not_found" }, 404);
        } else {
          const product = await getSharedCatalogProduct(productId);
          result = product ? catalogApiResponse({ product }) : catalogApiResponse({ error: "not_found" }, 404);
        }
      }
    }
    await send(request, response, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const clientErrors = new Set(["invalid_limit", "invalid_category", "invalid_search_query", "invalid_cursor", "expired_cursor", "invalid_updated_since"]);
    const status = clientErrors.has(message) ? 400 : message === "catalog_index_not_ready" ? 503 : 503;
    const code = clientErrors.has(message) || message === "catalog_index_not_ready" ? message : "catalog_unavailable";
    await send(request, response, catalogApiResponse({ error: code }, status));
  } finally {
    catalogApiGate.leave();
  }
}

const server = createServer((request, response) => {
  response.setTimeout(REQUEST_TIMEOUT_MS, () => response.destroy());
  void respond(request, response).catch(() => response.destroy());
});
server.headersTimeout = REQUEST_TIMEOUT_MS;
server.requestTimeout = REQUEST_TIMEOUT_MS;
server.maxHeadersCount = 32;
server.on("clientError", (_error, socket) => socket.destroy());
server.on("error", () => {
  process.stderr.write("shared-catalog-worker server error\n");
  process.exitCode = 1;
  server.close();
});
server.listen(PORT, HOST, () => process.stdout.write(`shared-catalog-worker listening on loopback port ${PORT}\n`));
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => server.close(() => process.exit(0)));
}
