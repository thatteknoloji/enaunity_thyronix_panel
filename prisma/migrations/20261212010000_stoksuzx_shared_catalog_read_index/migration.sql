-- Additive source-side read-path prerequisites. Apply only to an approved
-- isolated fixture/staging DB; production application requires a separate owner approval.
CREATE INDEX IF NOT EXISTS "Product_updatedAt_id_idx"
ON "Product" ("updatedAt" DESC, "id" ASC);

CREATE INDEX IF NOT EXISTS "Product_category_updatedAt_id_idx"
ON "Product" ("category", "updatedAt" DESC, "id" ASC);

CREATE INDEX IF NOT EXISTS "Product_subcategory_updatedAt_id_idx"
ON "Product" ("subcategory", "updatedAt" DESC, "id" ASC);

CREATE INDEX IF NOT EXISTS "Variant_productId_updatedAt_id_idx"
ON "Variant" ("productId", "updatedAt" DESC, "id" ASC);

CREATE VIRTUAL TABLE IF NOT EXISTS "SharedCatalogProductSearch" USING fts5(
  "productId" UNINDEXED,
  "name",
  "category",
  "subcategory",
  "sku",
  "barcode",
  "brand",
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS "SharedCatalogIndexState" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "lastRowId" INTEGER NOT NULL DEFAULT 0,
  "completed" BOOLEAN NOT NULL DEFAULT 0,
  "updatedAt" DATETIME NOT NULL
);

INSERT OR IGNORE INTO "SharedCatalogIndexState" ("id", "lastRowId", "completed", "updatedAt")
VALUES ('products', 0, 0, CURRENT_TIMESTAMP);

CREATE TRIGGER IF NOT EXISTS "SharedCatalogProductSearch_insert"
AFTER INSERT ON "Product"
BEGIN
  INSERT INTO "SharedCatalogProductSearch" ("rowid", "productId", "name", "category", "subcategory", "sku", "barcode", "brand")
  VALUES (NEW.rowid, NEW."id", NEW."name", NEW."category", NEW."subcategory", NEW."sku", NEW."barcode", NEW."brand");
END;

CREATE TRIGGER IF NOT EXISTS "SharedCatalogProductSearch_update"
AFTER UPDATE OF "name", "category", "subcategory", "sku", "barcode", "brand" ON "Product"
BEGIN
  DELETE FROM "SharedCatalogProductSearch" WHERE "rowid" = OLD.rowid;
  INSERT INTO "SharedCatalogProductSearch" ("rowid", "productId", "name", "category", "subcategory", "sku", "barcode", "brand")
  VALUES (NEW.rowid, NEW."id", NEW."name", NEW."category", NEW."subcategory", NEW."sku", NEW."barcode", NEW."brand");
END;

CREATE TRIGGER IF NOT EXISTS "SharedCatalogProductSearch_delete"
AFTER DELETE ON "Product"
BEGIN
  DELETE FROM "SharedCatalogProductSearch" WHERE "rowid" = OLD.rowid;
END;
