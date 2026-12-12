import { catalogApiResponse } from "@/lib/stoksuzx-catalog-auth";
import { listSharedCatalogVariants } from "@/lib/stoksuzx-shared-catalog";
import { withSharedCatalogAccess } from "../../../_lib";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return withSharedCatalogAccess(request, async () => {
    const { id } = await context.params;
    const result = await listSharedCatalogVariants(id, new URL(request.url).searchParams);
    return result ? catalogApiResponse(result) : catalogApiResponse({ error: "not_found" }, 404);
  });
}
