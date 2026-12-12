import { catalogApiGate, catalogApiResponse } from "@/lib/stoksuzx-catalog-auth";

export async function withSharedCatalogAccess(request: Request, operation: () => Promise<Response>): Promise<Response> {
  const authorization = catalogApiGate.authorize(request);
  if (!authorization.ok) return catalogApiResponse({ error: authorization.code }, authorization.status);
  if (!catalogApiGate.enter()) return catalogApiResponse({ error: "catalog_busy" }, 503);
  try {
    return await operation();
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message === "invalid_limit" || message === "invalid_category" || message === "invalid_search_query" || message === "invalid_cursor" || message === "expired_cursor" || message === "invalid_updated_since") {
      return catalogApiResponse({ error: message }, 400);
    }
    if (message === "catalog_index_not_ready") return catalogApiResponse({ error: message }, 503);
    // Intentionally omit database details, query values and credentials from logs/responses.
    return catalogApiResponse({ error: "catalog_unavailable" }, 503);
  } finally {
    catalogApiGate.leave();
  }
}
