import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";

const MAX_PAGE_SIZE = 50;
const MAX_QUERY_LENGTH = 120;
const MAX_QUERY_TOKENS = 6;
const CURSOR_TTL_MS = 24 * 60 * 60 * 1000;

type CursorPayload = { v: 1; kind: "products" | "variants"; id: string; updatedAt: number | string; scope: string; issuedAt: number };

type CategoryRow = { id: string; name: string; slug: string; parentId: string | null; sortOrder: number; active: number };
type ProductRow = {
  id: string; name: string; slug: string; category: string; subcategory: string; shortDescription: string; description: string;
  sku: string; barcode: string; brand: string; modelCode: string; specs: string; image: string; images: string; updatedAt: string | number;
  weight: number; dimensions: string; createdAt?: string;
};
type VariantRow = { id: string; sku: string; barcode: string; options: string; image: string; updatedAt: string | number };
type SharedCatalogGlobals = typeof globalThis & { __stoksuzxSharedCatalogReadOnlyDb?: DatabaseSync; __stoksuzxSharedCatalogReadOnlyPath?: string };

/** Dedicated SQLite handle for this API. It is never derived from the app's writable DATABASE_URL. */
export function getSharedCatalogReadOnlyDatabase(): DatabaseSync {
  const globals = globalThis as SharedCatalogGlobals;
  const configuredPath = process.env.STOKSUZX_SHARED_CATALOG_DB_PATH;
  if (!configuredPath || !isAbsolute(configuredPath)) throw new Error("catalog_unavailable");
  let resolvedPath: string;
  try {
    resolvedPath = realpathSync(configuredPath);
    if (!statSync(resolvedPath).isFile()) throw new Error("catalog_unavailable");
  } catch {
    throw new Error("catalog_unavailable");
  }
  if (globals.__stoksuzxSharedCatalogReadOnlyDb) {
    if (globals.__stoksuzxSharedCatalogReadOnlyPath !== resolvedPath) throw new Error("catalog_unavailable");
    return globals.__stoksuzxSharedCatalogReadOnlyDb;
  }
  try {
    const database = new DatabaseSync(resolvedPath, { readOnly: true, timeout: 250, allowExtension: false });
    database.exec("PRAGMA query_only = ON");
    globals.__stoksuzxSharedCatalogReadOnlyPath = resolvedPath;
    globals.__stoksuzxSharedCatalogReadOnlyDb = database;
    return database;
  } catch {
    // No fallback to Prisma or a read-write SQLite handle if this open fails.
    throw new Error("catalog_unavailable");
  }
}

function requireIndexes(table: "Product" | "Variant", required: string[]): void {
  const db = getSharedCatalogReadOnlyDatabase();
  const indexes = new Set(db.prepare(`PRAGMA index_list("${table}")`).all().map((row) => String((row as { name: string }).name)));
  if (required.some((name) => !indexes.has(name))) throw new Error("catalog_index_not_ready");
}

function dateFromSqlite(value: string | number): Date {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new Error("catalog_unavailable");
  return parsed;
}

function placeholders(count: number): string {
  if (count < 1) throw new Error("catalog_unavailable");
  return Array.from({ length: count }, () => "?").join(", ");
}

function cursorSecret(): string {
  return process.env.STOKSUZX_CATALOG_SECRET ?? "";
}

function signCursorPart(payload: string): string {
  return createHmac("sha256", cursorSecret()).update(payload).digest("base64url");
}

function encodeCursor(payload: CursorPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${encoded}.${signCursorPart(encoded)}`;
}

function decodeCursor(token: string | null, kind: CursorPayload["kind"], scope: string, parentId?: string): CursorPayload | null {
  if (!token) return null;
  if (token.length > 512 || !cursorSecret()) throw new Error("invalid_cursor");
  const [encoded, signature, extra] = token.split(".");
  if (!encoded || !signature || extra) throw new Error("invalid_cursor");
  const expected = Buffer.from(signCursorPart(encoded), "base64url");
  const received = Buffer.from(signature, "base64url");
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) throw new Error("invalid_cursor");
  let payload: unknown;
  try { payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")); } catch { throw new Error("invalid_cursor"); }
  if (!payload || typeof payload !== "object") throw new Error("invalid_cursor");
  const value = payload as Partial<CursorPayload>;
  const validUpdatedAt = Number.isSafeInteger(value.updatedAt) || (typeof value.updatedAt === "string" && Number.isFinite(Date.parse(value.updatedAt)));
  if (value.v !== 1 || value.kind !== kind || value.scope !== scope || typeof value.id !== "string" || !value.id || !validUpdatedAt || !Number.isSafeInteger(value.issuedAt)) throw new Error("invalid_cursor");
  if (Date.now() - (value.issuedAt as number) > CURSOR_TTL_MS || Date.now() < (value.issuedAt as number) - 60_000) throw new Error("expired_cursor");
  if (parentId && value.scope !== scope) throw new Error("invalid_cursor");
  return value as CursorPayload;
}

function createCursor(kind: CursorPayload["kind"], id: string, updatedAt: string | number, scope: string): string {
  // Preserve SQLite's storage type so indexed keyset comparisons remain type-correct.
  return encodeCursor({ v: 1, kind, id, updatedAt, scope, issuedAt: Date.now() });
}

function normalizeSearch(raw: string | null): { text: string; fts: string } | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_QUERY_LENGTH) throw new Error("invalid_search_query");
  const tokens = trimmed.normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? [];
  if (tokens.length > MAX_QUERY_TOKENS) throw new Error("invalid_search_query");
  if (!tokens.length) throw new Error("invalid_search_query");
  return { text: tokens.join(" ").toLocaleLowerCase("tr-TR"), fts: tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(" AND ") };
}

function filterScope(categoryId: string | null, search: string | null): string {
  return createHash("sha256").update(`${categoryId ?? ""}\0${search ?? ""}`).digest("hex").slice(0, 32);
}

function parseJson(value: string | null | undefined): unknown {
  if (!value || value.length > 32_000) return null;
  try { return JSON.parse(value); } catch { return null; }
}

const PRIVATE_ATTRIBUTE_KEY = /(?:cost|price|stock|inventory|supplier|vendor|purchase|wholesale|retail|margin|profit|vat|tax|customer|dealer|buyer|order|payment|email|phone|address|token|secret|credential|iban|password|private|internal|source.?url|user.?id|account|fiyat|stok|tedarik|maliyet|marj|kâr|kar|kdv|vergi|müşteri|musteri|bayi|sipariş|siparis|ödeme|odeme|telefon|adres|gizli|özel|ozel|kaynak.?url|hesap)/iu;

function isPublicAttributeName(name: string): boolean {
  return name.length <= 180 && !PRIVATE_ATTRIBUTE_KEY.test(name);
}

function attributesFrom(value: string | null | undefined, maxItems = 200): Array<{ name: string; value: string; unit?: string | null }> {
  const parsed = parseJson(value);
  if (Array.isArray(parsed)) return parsed.slice(0, maxItems).flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const item = row as Record<string, unknown>;
    if (typeof item.name !== "string" || !isPublicAttributeName(item.name) || typeof item.value !== "string") return [];
    return [{ name: item.name.slice(0, 180), value: item.value.slice(0, 500), unit: typeof item.unit === "string" ? item.unit.slice(0, 32) : null }];
  });
  if (parsed && typeof parsed === "object") return Object.entries(parsed as Record<string, unknown>).slice(0, maxItems).flatMap(([name, val]) => {
    if (!isPublicAttributeName(name) || (typeof val !== "string" && typeof val !== "number" && typeof val !== "boolean")) return [];
    return [{ name: name.slice(0, 180), value: String(val).slice(0, 500) }];
  });
  return [];
}

/** Return an opaque, relative public-media reference only; never an arbitrary URL or access token. */
function safeMediaRef(value: string | null | undefined): string | null {
  if (!value || value.length > 500 || !value.startsWith("/uploads/")) return null;
  if (value.startsWith("//") || value.includes("//") || value.includes("\\") || value.split("/").some((part) => part === ".." || part === ".")) return null;
  if (!/^\/uploads\/[\p{L}\p{N}._/ -]+\.(?:png|jpe?g|webp|avif)$/iu.test(value)) return null;
  return value;
}

export async function getSharedCatalogHealth(): Promise<void> {
  getSharedCatalogReadOnlyDatabase().prepare("SELECT 1 AS ok").get();
}

export async function listSharedCatalogCategories(limitInput: string | null) {
  const limit = limitInput === null ? 200 : Number(limitInput);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error("invalid_limit");
  const rows = getSharedCatalogReadOnlyDatabase().prepare(`
    SELECT id, name, slug, parentId, sortOrder, active
    FROM Category WHERE active = 1
    ORDER BY parentId ASC, sortOrder ASC, id ASC LIMIT ?
  `).all(limit) as CategoryRow[];
  return rows.map((row) => ({ sourceCategoryId: row.id, name: row.name, slug: row.slug, parentSourceCategoryId: row.parentId }));
}

function sourceProductDto(product: {
  id: string; name: string; slug: string; category: string; subcategory: string; shortDescription: string; description: string;
  sku: string; barcode: string; brand: string; modelCode: string; specs: string; image: string; images: string; updatedAt: Date | string | number;
  weight: number; dimensions: string; variantCount?: number;
}, categories: Array<{ id: string; name: string; slug: string; parentId: string | null }>, includeDetails = true) {
  const category = categories.find((row) => row.name === product.category || row.slug === product.category || row.name === product.subcategory || row.slug === product.subcategory);
  const refs = [...new Set([product.image, ...(Array.isArray(parseJson(product.images)) ? parseJson(product.images) as string[] : [])]
    .map((item) => safeMediaRef(typeof item === "string" ? item : null))
    .filter((item): item is string => Boolean(item)))];
  const attributes = attributesFrom(product.specs, includeDetails ? 200 : 20);
  if (product.weight > 0 && attributes.length < (includeDetails ? 200 : 20)) attributes.push({ name: "Ağırlık", value: String(product.weight), unit: "kg" });
  if (product.dimensions && attributes.length < (includeDetails ? 200 : 20)) attributes.push({ name: "Ölçüler", value: product.dimensions.slice(0, 300) });
  return {
    sourceProductId: product.id,
    name: product.name.slice(0, 300),
    slug: product.slug.slice(0, 300),
    categoryId: category?.id ?? null,
    categoryName: category?.name ?? product.category.slice(0, 300),
    brand: product.brand.slice(0, 180) || null,
    modelCode: product.modelCode.slice(0, 180) || null,
    shortDescription: product.shortDescription.slice(0, 2_000) || null,
    description: includeDetails ? product.description.slice(0, 20_000) || null : null,
    sku: product.sku.slice(0, 180) || null,
    barcode: product.barcode.slice(0, 180) || null,
    attributes,
    sourceUpdatedAt: (product.updatedAt instanceof Date ? product.updatedAt : dateFromSqlite(product.updatedAt)).toISOString(),
    ...(typeof product.variantCount === "number" ? { variantCount: product.variantCount } : {}),
    coverMediaId: refs[0] ?? null,
    galleryMediaRefs: refs.slice(1, 12),
    // Amount, VAT, source inventory and supplier cost are deliberately not serialized.
    commercialStatus: "UNVERIFIED" as const,
  };
}

export async function listSharedCatalogProducts(params: URLSearchParams) {
  const rawLimit = params.get("limit") ?? "25";
  const limit = Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) throw new Error("invalid_limit");
  const query = normalizeSearch(params.get("q"));
  const categoryId = params.get("categoryId");
  const updatedSinceRaw = params.get("updatedSince");
  const updatedSince = updatedSinceRaw ? new Date(updatedSinceRaw) : null;
  if (updatedSinceRaw && (!updatedSince || !Number.isFinite(updatedSince.getTime()) || updatedSince.toISOString() !== updatedSinceRaw)) throw new Error("invalid_updated_since");
  if (query) await assertSharedCatalogSearchReady();
  if (categoryId && (categoryId.length > 180 || !/^[A-Za-z0-9_-]+$/.test(categoryId))) throw new Error("invalid_category");
  const scope = createHash("sha256").update(`${filterScope(categoryId, query?.text ?? null)}\0${updatedSince?.toISOString() ?? ""}`).digest("hex").slice(0, 32);
  const cursor = decodeCursor(params.get("cursor"), "products", scope);
  const db = getSharedCatalogReadOnlyDatabase();
  if (categoryId) requireIndexes("Product", ["Product_category_updatedAt_id_idx", "Product_subcategory_updatedAt_id_idx"]);
  else requireIndexes("Product", ["Product_updatedAt_id_idx"]);
  const activeCategories = categoryId ? db.prepare(`
    SELECT id, name, slug, parentId, sortOrder, active FROM Category WHERE active = 1
    ORDER BY parentId ASC, sortOrder ASC, id ASC LIMIT 200
  `).all() as CategoryRow[] : null;
  const category = activeCategories?.find((row) => row.id === categoryId || row.slug === categoryId) ?? null;
  if (categoryId && !category) return { items: [], nextCursor: null };

  const categoryIds = new Set(category ? [category.id] : []);
  if (category && activeCategories) {
    for (let depth = 0; depth < 200; depth += 1) {
      let added = false;
      for (const row of activeCategories) {
        if (row.parentId && categoryIds.has(row.parentId) && !categoryIds.has(row.id)) {
          categoryIds.add(row.id);
          added = true;
        }
      }
      if (!added) break;
    }
  }
  const categoryNames = category && activeCategories ? activeCategories.filter((row) => categoryIds.has(row.id)).map((row) => row.name) : [];

  const filters: string[] = ["1 = 1"];
  const values: Array<string | number> = [];
  if (categoryNames.length) {
    filters.push(`(p.category IN (${placeholders(categoryNames.length)}) OR p.subcategory IN (${placeholders(categoryNames.length)}))`);
    values.push(...categoryNames, ...categoryNames);
  }
  if (updatedSince) { filters.push("p.updatedAt >= ?"); values.push(updatedSince.getTime()); }
  if (query) { filters.push("SharedCatalogProductSearch MATCH ?"); values.push(query.fts); }
  if (cursor) {
    filters.push("(p.updatedAt < ? OR (p.updatedAt = ? AND p.id > ?))");
    values.push(cursor.updatedAt, cursor.updatedAt, cursor.id);
  }
  const join = query ? `JOIN "SharedCatalogProductSearch" ON SharedCatalogProductSearch.productId = p.id` : "";
  const ids = db.prepare(`
    SELECT p.id AS id, p.updatedAt AS updatedAt FROM "Product" p ${join}
    WHERE ${filters.join(" AND ")}
    ORDER BY p.updatedAt DESC, p.id ASC
    LIMIT ?
  `).all(...values, limit + 1) as Array<{ id: string; updatedAt: string | number }>;
  const hasNext = ids.length > limit;
  const pageIds = ids.slice(0, limit).map((row) => row.id);
  if (!pageIds.length) return { items: [], nextCursor: null };
  const products = db.prepare(`SELECT id, name, slug, category, subcategory, shortDescription, description,
    sku, barcode, brand, modelCode, specs, image, images, weight, dimensions, updatedAt
    FROM Product WHERE id IN (${placeholders(pageIds.length)})`).all(...pageIds) as ProductRow[];
  const variantCounts = db.prepare(`SELECT productId, COUNT(*) AS count FROM Variant
    WHERE active = 1 AND productId IN (${placeholders(pageIds.length)}) GROUP BY productId`).all(...pageIds) as Array<{ productId: string; count: number }>;
  const categories = activeCategories ?? db.prepare(`SELECT id, name, slug, parentId, sortOrder, active
    FROM Category WHERE active = 1 ORDER BY parentId ASC, sortOrder ASC, id ASC LIMIT 200`).all() as CategoryRow[];
  const counts = new Map(variantCounts.map((item) => [item.productId, Number(item.count)]));
  const byId = new Map(products.map((item) => [item.id, item]));
  const ordered = pageIds.flatMap((id) => {
    const item = byId.get(id);
    return item ? [sourceProductDto({ ...item, variantCount: counts.get(id) ?? 0 }, categories, false)] : [];
  });
  const last = ids[limit - 1];
  return { items: ordered, nextCursor: hasNext && last ? createCursor("products", last.id, last.updatedAt, scope) : null };
}

export async function getSharedCatalogProduct(productId: string) {
  if (!/^[A-Za-z0-9_-]{1,180}$/.test(productId)) return null;
  const db = getSharedCatalogReadOnlyDatabase();
  const product = db.prepare(`SELECT id, name, slug, category, subcategory, shortDescription, description,
    sku, barcode, brand, modelCode, specs, image, images, weight, dimensions, updatedAt
    FROM Product WHERE id = ?`).get(productId) as ProductRow | undefined;
  if (!product) return null;
  const count = db.prepare("SELECT COUNT(*) AS count FROM Variant WHERE productId = ? AND active = 1").get(productId) as { count: number };
  const categories = db.prepare(`SELECT id, name, slug, parentId, sortOrder, active FROM Category
    WHERE active = 1 ORDER BY parentId ASC, sortOrder ASC, id ASC LIMIT 200`).all() as CategoryRow[];
  return sourceProductDto({ ...product, variantCount: Number(count.count) }, categories);
}

function normalizeVariantOptions(value: string): Record<string, string> {
  const parsed = parseJson(value);
  if (Array.isArray(parsed)) return Object.fromEntries(parsed.slice(0, 30).flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const item = row as Record<string, unknown>;
    if (typeof item.name === "string" && typeof item.value === "string") return [[item.name.slice(0, 180), item.value.slice(0, 300)]];
    if (typeof item.key === "string" && typeof item.value === "string") return [[item.key.slice(0, 180), item.value.slice(0, 300)]];
    return [];
  }));
  if (!parsed || typeof parsed !== "object") return {};
  return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).slice(0, 30).flatMap(([key, item]) => typeof item === "string" || typeof item === "number" ? [[key.slice(0, 180), String(item).slice(0, 300)]] : []));
}

export async function listSharedCatalogVariants(productId: string, params: URLSearchParams) {
  if (!/^[A-Za-z0-9_-]{1,180}$/.test(productId)) return null;
  const db = getSharedCatalogReadOnlyDatabase();
  const product = db.prepare("SELECT id FROM Product WHERE id = ?").get(productId) as { id: string } | undefined;
  if (!product) return null;
  const rawLimit = params.get("limit") ?? "25";
  const limit = Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) throw new Error("invalid_limit");
  requireIndexes("Variant", ["Variant_productId_updatedAt_id_idx"]);
  const scope = createHash("sha256").update(productId).digest("hex").slice(0, 32);
  const cursor = decodeCursor(params.get("cursor"), "variants", scope, productId);
  const values: Array<string | number> = [productId];
  const afterCursor = cursor ? "AND (updatedAt < ? OR (updatedAt = ? AND id > ?))" : "";
  if (cursor) values.push(cursor.updatedAt, cursor.updatedAt, cursor.id);
  const rows = db.prepare(`SELECT id, sku, barcode, options, image, updatedAt FROM Variant
    WHERE productId = ? AND active = 1 ${afterCursor}
    ORDER BY updatedAt DESC, id ASC LIMIT ?`).all(...values, limit + 1) as VariantRow[];
  const hasNext = rows.length > limit;
  const page = rows.slice(0, limit);
  return {
    items: page.map((row) => ({
      sourceVariantId: row.id,
      name: Object.entries(normalizeVariantOptions(row.options)).map(([key, value]) => `${key}: ${value}`).join(" · ").slice(0, 300),
      sku: row.sku.slice(0, 180) || null,
      barcode: row.barcode.slice(0, 180) || null,
      options: normalizeVariantOptions(row.options),
      sourceUpdatedAt: dateFromSqlite(row.updatedAt).toISOString(),
      commercialStatus: "UNVERIFIED" as const,
      mediaRef: safeMediaRef(row.image),
      // Variant price, stock and cost fields are intentionally omitted until their meaning is verified.
    })),
    nextCursor: hasNext && page.length ? createCursor("variants", page.at(-1)!.id, page.at(-1)!.updatedAt, scope) : null,
  };
}

export async function assertSharedCatalogSearchReady(): Promise<void> {
  const db = getSharedCatalogReadOnlyDatabase();
  let state: { completed: number } | undefined;
  try {
    state = db.prepare("SELECT completed FROM SharedCatalogIndexState WHERE id = ?").get("products") as { completed: number } | undefined;
    // Prepare the MATCH table only after confirming the migration exists.
    db.prepare('SELECT rowid FROM "SharedCatalogProductSearch" WHERE "SharedCatalogProductSearch" MATCH ? LIMIT 1').get('"readinessprobe"');
  } catch {
    throw new Error("catalog_index_not_ready");
  }
  if (!state || Number(state.completed) !== 1) throw new Error("catalog_index_not_ready");
}

export const sharedCatalogLimits = { maxPageSize: MAX_PAGE_SIZE, maxQueryLength: MAX_QUERY_LENGTH, maxQueryTokens: MAX_QUERY_TOKENS } as const;
