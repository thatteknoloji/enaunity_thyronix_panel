import { catalogApiResponse } from "@/lib/stoksuzx-catalog-auth";
import { listSharedCatalogCategories } from "@/lib/stoksuzx-shared-catalog";
import { withSharedCatalogAccess } from "../_lib";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  return withSharedCatalogAccess(request, async () => {
    const { searchParams } = new URL(request.url);
    const items = await listSharedCatalogCategories(searchParams.get("limit"));
    return catalogApiResponse({ items });
  });
}
