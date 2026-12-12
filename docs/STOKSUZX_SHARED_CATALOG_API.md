# STOKSUZX Shared Catalog API — Isolated Staging

Status: **implemented and HTTP-tested on a synthetic, isolated SQLite fixture; not deployed to ENA**.

## Routes

- `GET /v1/shared-catalog/health` — fixed-cost `SELECT 1`.
- `GET /v1/shared-catalog/categories?limit=200` — bounded flat category tree with stable parent IDs; no product counts.
- `GET /v1/shared-catalog/products?limit=25&q=&categoryId=&cursor=&updatedSince=` — allowlisted product listing and keyset pagination.
- `GET /v1/shared-catalog/products/:id` — one product detail.
- `GET /v1/shared-catalog/products/:id/variants?limit=25&cursor=` — on-demand bounded variant pages.

All routes are GET-only, server-to-server HMAC authenticated, no-store, response-size-limited, and return generic errors. The source service key is separate from dealer and admin sessions. The implementation enforces a 60-second timestamp window, 60 requests/minute per key, three concurrent handlers per process, max page size 50, query length/token bounds, a 1.5 MB response bound, and no retries. Read-only commercial meanings remain `UNVERIFIED`: product/variant cost, sale price, VAT, inventory and reservation values are omitted. Public source media is represented only by validated `/uploads/` references; no file bytes are copied. Rights remain a separate gate.

Product search uses FTS5 on name/category/subcategory/SKU/barcode/brand only. Search returns `503 catalog_index_not_ready` until the bounded index backfill marks its checkpoint complete. Product and category listing use explicit stable keyset ordering and additive SQLite indexes. No `COUNT(*)`, full media scan or all-variant load is performed. The staging-only backfill command accepts only the exact `/tmp/stoksuzx-ena-staging/ena-shared-catalog-staging.sqlite` file, rejects a symlinked DB file, and re-reads the batch's product fields inside its write transaction so concurrent edits are not overwritten by an older scan snapshot. It intentionally refuses other paths.

Product attributes are key/value pass-through data, so the API filters sensitive commerce, supplier, customer, account and credential-like attribute names before serialization. This denylist is defense in depth; before live use it must be checked against the source product schema and may be replaced with an explicit public-attribute allowlist if the source contains ambiguous names.

## Staging evidence

- Staging checkout: `/tmp/stoksuzx-ena-staging/enaunity`, local branch `codex/stoksuzx-shared-catalog-api`, based on upstream `main` SHA `a08282dd4d1a08c3ab0e808cb0f6aafaa19a0a38`.
- Staging DB: `/tmp/stoksuzx-ena-staging/ena-shared-catalog-staging.sqlite`; only three synthetic test products and three variants, no ENA source rows or customer data.
- Isolated HTTP port: `127.0.0.1:14690`; server stopped after tests.
- The signed HTTP test validates health, category list, search, category filtering, cursor pagination, detail, variants, media references, omitted commercial/private fields, auth rejection, method rejection and page-size bounds.
- The STOKSUZX `EnaSharedCatalogClient` was exercised over actual local HTTP against these fixture routes: health, list, search, pagination, `updatedSince`, detail, categories and variants all passed. This proves protocol interoperability with the fixture only, not access to real ENA records.
- The isolated fixture includes sentinel cost/stock fields and sensitive supplier/account attributes; assertions confirm those are omitted from product and detail payloads.
- `EXPLAIN QUERY PLAN` on the fixture showed the Product timestamp/category/subcategory and Variant product/update indexes, plus the FTS virtual index. This is a query-shape check on three fixture rows, not a production load benchmark.

## Live boundary

No ENA live app, production database, index, Nginx, Cloudflare, credential store or deployment was changed or queried. Before live use, separately approve the exact release base, isolated staging deployment path/port, key provisioning, additive migration, bounded index backfill/maintenance window, and rollout/rollback. Rate and concurrency limits currently live in one process; a multi-worker deployment must add shared ingress limits or prove a single-worker deployment before source exposure. Source stock/price/VAT semantics, shared-stock reservation and commercial media rights remain unverified, so sale eligibility stays blocked.

## Isolated build unblock

The first isolated build found `src/app/admin/page-factory/data/import/page.tsx` was a zero-byte file at the reviewed upstream base; this was independent of the shared catalog patch. The route now renders the existing `DataUniverseImportAdmin` component. The next build exposed another zero-byte route already linked from the product import tabs, so `/admin/products/import/history` now renders a bounded view over the existing admin-only import-jobs endpoint. No API behavior or import processing was disabled. The full local build completed with an ephemeral in-process JWT test secret and the synthetic fixture DB. It emitted an existing Prisma Edge Runtime `setImmediate` warning; this is unrelated to the shared catalog routes and should be addressed separately before any release.
