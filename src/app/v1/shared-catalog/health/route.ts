import { catalogApiResponse } from "@/lib/stoksuzx-catalog-auth";
import { getSharedCatalogHealth } from "@/lib/stoksuzx-shared-catalog";
import { withSharedCatalogAccess } from "../_lib";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  return withSharedCatalogAccess(request, async () => {
    await getSharedCatalogHealth();
    return catalogApiResponse({ status: "ok", service: "shared-catalog", readonly: true });
  });
}
