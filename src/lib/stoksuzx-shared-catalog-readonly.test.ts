import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";

test("shared catalog uses a strict read-only SQLite handle and bounded indexed reads", async () => {
  const directory = mkdtempSync(join(tmpdir(), "stoksuzx-shared-catalog-fixture-"));
  const path = join(directory, "fixture.sqlite");
  const writer = new DatabaseSync(path);
  try {
    writer.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA wal_autocheckpoint=0;
      CREATE TABLE Category (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL, parentId TEXT, sortOrder INTEGER NOT NULL, active INTEGER NOT NULL);
      CREATE TABLE Product (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL, category TEXT NOT NULL, subcategory TEXT NOT NULL,
        shortDescription TEXT NOT NULL, description TEXT NOT NULL, sku TEXT NOT NULL, barcode TEXT NOT NULL,
        brand TEXT NOT NULL, modelCode TEXT NOT NULL, specs TEXT NOT NULL, image TEXT NOT NULL, images TEXT NOT NULL,
        weight REAL NOT NULL, dimensions TEXT NOT NULL, updatedAt TEXT NOT NULL, createdAt TEXT NOT NULL
      );
      CREATE TABLE Variant (id TEXT PRIMARY KEY, productId TEXT NOT NULL, active INTEGER NOT NULL, sku TEXT NOT NULL,
        barcode TEXT NOT NULL, options TEXT NOT NULL, image TEXT NOT NULL, updatedAt TEXT NOT NULL);
      CREATE INDEX Product_updatedAt_id_idx ON Product(updatedAt DESC, id ASC);
      CREATE INDEX Product_category_updatedAt_id_idx ON Product(category, updatedAt DESC, id ASC);
      CREATE INDEX Product_subcategory_updatedAt_id_idx ON Product(subcategory, updatedAt DESC, id ASC);
      CREATE INDEX Variant_productId_updatedAt_id_idx ON Variant(productId, updatedAt DESC, id ASC);
      CREATE VIRTUAL TABLE SharedCatalogProductSearch USING fts5(productId UNINDEXED, name, category, subcategory, sku, barcode, brand);
      CREATE TABLE SharedCatalogIndexState (id TEXT PRIMARY KEY, completed INTEGER NOT NULL);
      INSERT INTO Category VALUES ('cat-fixture', 'Dekorasyon', 'dekorasyon', NULL, 1, 1);
      INSERT INTO Product VALUES
        ('product-fixture-1', 'Kanvas tablo', 'kanvas-tablo', 'Dekorasyon', '', 'Kısa metin', 'Detay', 'SKU-1', '', 'Marka', '', '[]', '/uploads/a.jpg', '[]', 1, '10x10', '2026-12-12T10:00:00.000Z', '2026-12-11T10:00:00.000Z'),
        ('product-fixture-2', 'Cam tablo', 'cam-tablo', 'Dekorasyon', '', 'Kısa metin', 'Detay', 'SKU-2', '', 'Marka', '', '[]', '/uploads/b.jpg', '[]', 1, '20x20', '2026-12-12T11:00:00.000Z', '2026-12-11T11:00:00.000Z');
      INSERT INTO Variant VALUES
        ('variant-fixture-1', 'product-fixture-1', 1, 'VAR-1', '', '{"ölçü":"10x10"}', '/uploads/a.jpg', '2026-12-12T10:00:00.000Z'),
        ('variant-fixture-2', 'product-fixture-1', 1, 'VAR-2', '', '{"ölçü":"20x20"}', '', '2026-12-12T11:00:00.000Z');
      INSERT INTO SharedCatalogProductSearch(rowid, productId, name, category, subcategory, sku, barcode, brand)
        SELECT rowid, id, name, category, subcategory, sku, barcode, brand FROM Product;
      INSERT INTO SharedCatalogIndexState VALUES ('products', 1);
    `);
    assert.equal(existsSync(`${path}-wal`), true, "fixture must retain a WAL while its writer remains open");
    assert.equal(existsSync(`${path}-shm`), true, "fixture must retain shared-memory state while its writer remains open");
    process.env.STOKSUZX_SHARED_CATALOG_DB_PATH = path;
    process.env.STOKSUZX_CATALOG_SECRET = "synthetic-only-test-secret";

    const catalog = await import("./stoksuzx-shared-catalog");
    const readOnly = catalog.getSharedCatalogReadOnlyDatabase();
    assert.equal((readOnly.prepare("SELECT COUNT(*) AS count FROM Product").get() as { count: number }).count, 2);
    assert.throws(() => readOnly.prepare("DELETE FROM Product WHERE id = ?").run("product-fixture-1"), /readonly/i);
    assert.throws(() => readOnly.exec("CREATE TABLE MustNotExist (id TEXT)"), /readonly/i);
    assert.equal(readOnly.prepare("SELECT name FROM sqlite_schema WHERE name = 'MustNotExist'").get(), undefined);

    await catalog.getSharedCatalogHealth();
    assert.equal((await catalog.listSharedCatalogCategories(null)).length, 1);
    const firstPage = await catalog.listSharedCatalogProducts(new URLSearchParams("limit=1"));
    assert.equal(firstPage.items[0]?.sourceProductId, "product-fixture-2");
    assert.ok(firstPage.nextCursor);
    const secondPage = await catalog.listSharedCatalogProducts(new URLSearchParams(`limit=1&cursor=${encodeURIComponent(firstPage.nextCursor!)}`));
    assert.equal(secondPage.items[0]?.sourceProductId, "product-fixture-1");
    assert.equal(secondPage.nextCursor, null);
    const categoryPage = await catalog.listSharedCatalogProducts(new URLSearchParams("limit=10&categoryId=cat-fixture"));
    assert.equal(categoryPage.items.length, 2);
    const searchPage = await catalog.listSharedCatalogProducts(new URLSearchParams("limit=10&q=Kanvas"));
    assert.equal(searchPage.items[0]?.sourceProductId, "product-fixture-1");
    const details = await catalog.getSharedCatalogProduct("product-fixture-1");
    assert.equal(details?.variantCount, 2);
    const variants = await catalog.listSharedCatalogVariants("product-fixture-1", new URLSearchParams("limit=1"));
    assert.equal(variants?.items[0]?.sourceVariantId, "variant-fixture-2");
    assert.ok(variants?.nextCursor);

    writer.exec("DROP INDEX Product_updatedAt_id_idx");
    await assert.rejects(catalog.listSharedCatalogProducts(new URLSearchParams("limit=1")), /catalog_index_not_ready/);
    writer.exec("DROP INDEX Variant_productId_updatedAt_id_idx");
    await assert.rejects(catalog.listSharedCatalogVariants("product-fixture-1", new URLSearchParams("limit=1")), /catalog_index_not_ready/);
    delete process.env.STOKSUZX_SHARED_CATALOG_DB_PATH;
    assert.throws(() => catalog.getSharedCatalogReadOnlyDatabase(), /catalog_unavailable/);
  } finally {
    writer.close();
    try { rmSync(directory, { recursive: true, force: true }); } catch { /* The test process closes its read-only handle on exit. */ }
    delete process.env.STOKSUZX_SHARED_CATALOG_DB_PATH;
    delete process.env.STOKSUZX_CATALOG_SECRET;
  }
});
