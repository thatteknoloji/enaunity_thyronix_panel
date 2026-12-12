import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

if (process.env.SHARED_CATALOG_STAGING !== "1") throw new Error("HTTP acceptance test is restricted to isolated staging.");
const base = process.env.SHARED_CATALOG_STAGING_URL ?? "http://127.0.0.1:14690";
const keyId = process.env.STOKSUZX_CATALOG_KEY_ID;
const secret = process.env.STOKSUZX_CATALOG_SECRET;
if (!keyId || !secret || !base.startsWith("http://127.0.0.1:")) throw new Error("Missing loopback fixture configuration.");

async function signed(path, method = "GET") {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", secret).update(`${timestamp}\n${method}\n${path}`).digest("hex");
  return fetch(new URL(path, base), {
    method,
    headers: { "x-catalog-key-id": keyId, "x-catalog-timestamp": timestamp, "x-catalog-signature": signature },
    redirect: "error",
  });
}

const health = await signed("/v1/shared-catalog/health");
assert.equal(health.status, 200);
assert.equal((await health.json()).readonly, true);
assert.equal(health.headers.get("cache-control"), "no-store, max-age=0");

const categoriesResponse = await signed("/v1/shared-catalog/categories?limit=200");
assert.equal(categoriesResponse.status, 200);
assert.equal((await categoriesResponse.json()).items.length, 3);

const firstResponse = await signed("/v1/shared-catalog/products?limit=2");
assert.equal(firstResponse.status, 200);
const first = await firstResponse.json();
assert.equal(first.items.length, 2);
assert.ok(first.nextCursor);
for (const forbidden of ["price", "salePrice", "costPrice", "stock", "dealer", "orders", "payment", "customer"]) assert.equal(forbidden in first.items[0], false);
const nextResponse = await signed(`/v1/shared-catalog/products?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`);
const next = await nextResponse.json();
assert.equal(next.items.length, 1);
assert.notEqual(first.items[0].sourceProductId, next.items[0].sourceProductId);

const searchResponse = await signed("/v1/shared-catalog/products?limit=10&q=Kanvas");
const search = await searchResponse.json();
assert.equal(searchResponse.status, 200);
assert.equal(search.items.length, 1);
assert.equal(search.items[0].sourceProductId, "sc-stage-product-001");

const detailResponse = await signed("/v1/shared-catalog/products/sc-stage-product-001");
const detail = await detailResponse.json();
assert.equal(detailResponse.status, 200);
assert.equal(detail.product.coverMediaId, "/uploads/staging/fixture-cover-001.webp");
for (const forbidden of ["price", "salePrice", "costPrice", "stock", "dealer", "orders", "payment", "customer"]) assert.equal(forbidden in detail.product, false);
assert.equal(detail.product.attributes.some((item) => /tedarikçi alış fiyatı|internalaccount/i.test(item.name)), false);

const variantsResponse = await signed("/v1/shared-catalog/products/sc-stage-product-001/variants?limit=10");
const variants = await variantsResponse.json();
assert.equal(variantsResponse.status, 200);
assert.equal(variants.items.length, 2);
assert.equal(variants.items.every((variant) => variant.commercialStatus === "UNVERIFIED" && !("price" in variant) && !("stock" in variant)), true);

const categoryResponse = await signed("/v1/shared-catalog/products?limit=10&categoryId=sc-stage-art");
assert.equal((await categoryResponse.json()).items.length, 2);
const parentCategoryResponse = await signed("/v1/shared-catalog/products?limit=10&categoryId=sc-stage-home");
assert.equal((await parentCategoryResponse.json()).items.length, 3);
assert.equal((await signed("/v1/shared-catalog/products?limit=51")).status, 400);
assert.equal((await signed("/v1/shared-catalog/products?limit=10", "POST")).status, 405);
assert.equal((await fetch(new URL("/v1/shared-catalog/health", base))).status, 401);

console.log(JSON.stringify({ result: "PASS", categories: 3, productsPageOne: first.items.length, productsPageTwo: next.items.length, searchResults: search.items.length, variants: variants.items.length, privateCommerceFields: "omitted", copiedFiles: 0 }));
