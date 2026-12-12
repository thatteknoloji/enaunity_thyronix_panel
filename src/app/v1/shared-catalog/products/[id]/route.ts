import { catalogApiResponse } from "@/lib/stoksuzx-catalog-auth";
import { getSharedCatalogProduct } from "@/lib/stoksuzx-shared-catalog";
import { withSharedCatalogAccess } from "../../_lib";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return withSharedCatalogAccess(request, async () => {
    const { id } = await context.params;
    const product = await getSharedCatalogProduct(id);
    return product ? catalogApiResponse({ product }) : catalogApiResponse({ error: "not_found" }, 404);
  });
}
