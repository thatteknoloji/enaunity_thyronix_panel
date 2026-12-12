import { DatabaseSync } from "node:sqlite";
import { createInterface } from "node:readline/promises";
import { lstat, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, resolve } from "node:path";

type Options = {
  databasePath: string;
  environment: "fixture" | "staging" | "production";
  apply: boolean;
  maxProducts: number;
  batchSize: number;
  delayMs: number;
  maxRuntimeSeconds: number;
  backupPath: string;
};

function argValue(name: string): string | null {
  const prefix = `${name}=`;
  const item = process.argv.slice(2).find((value) => value.startsWith(prefix));
  return item ? item.slice(prefix.length) : null;
}

function parseInteger(name: string, fallback: number, min: number, max: number): number {
  const raw = argValue(name);
  const value = raw === null ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`invalid_${name.slice(2).replaceAll("-", "_")}`);
  return value;
}

function parseOptions(): Options {
  const databasePath = argValue("--database-path");
  const environment = argValue("--environment");
  const allowed = new Set(["fixture", "staging", "production"]);
  if (!databasePath || !isAbsolute(databasePath) || !environment || !allowed.has(environment)) {
    throw new Error("usage: --database-path=/absolute/path --environment=fixture|staging|production [--apply --max-products=1..10000]");
  }
  const apply = process.argv.includes("--apply");
  if (process.argv.includes("--dry-run") && apply) throw new Error("choose_one_mode");
  return {
    databasePath: resolve(databasePath),
    environment: environment as Options["environment"],
    apply,
    maxProducts: parseInteger("--max-products", 250, 1, 10_000),
    batchSize: parseInteger("--batch-size", 100, 25, 250),
    delayMs: parseInteger("--delay-ms", 100, 40, 10_000),
    maxRuntimeSeconds: parseInteger("--max-runtime-seconds", 30, 1, 300),
    backupPath: resolve(argValue("--backup-path") ?? ""),
  };
}

async function checkedDatabasePath(options: Options): Promise<string> {
  const path = options.databasePath;
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("database_must_be_regular_non_symlink_file");
  const canonical = await realpath(path);
  const fixtureRoot = await realpath("/tmp").then((root) => `${root}/stoksuzx-shared-catalog-fixtures/`);
  const approvedStagingPath = await realpath("/tmp").then((root) => `${root}/stoksuzx-ena-staging/ena-shared-catalog-staging.sqlite`);
  if (options.environment === "fixture" && !(canonical.startsWith(fixtureRoot) && basename(canonical).endsWith("-fixture.sqlite"))) {
    throw new Error("fixture_path_not_allowlisted");
  }
  if (options.environment === "staging" && canonical !== approvedStagingPath) {
    throw new Error("staging_path_not_allowlisted");
  }
  const tempRoot = await realpath("/tmp");
  if (options.environment === "production" && (canonical.startsWith(`${tempRoot}/`) || canonical.includes("/node_modules/"))) {
    throw new Error("production_path_not_allowed");
  }
  return canonical;
}

function validateSchema(db: DatabaseSync): void {
  const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all() as Array<{ name: string }>).map((row) => row.name));
  for (const table of ["Product", "SharedCatalogIndexState", "SharedCatalogProductSearch"]) {
    if (!tables.has(table)) throw new Error("shared_catalog_index_schema_missing");
  }
  const productColumns = new Set((db.prepare('PRAGMA table_info("Product")').all() as Array<{ name: string }>).map((row) => row.name));
  for (const column of ["id", "name", "category", "subcategory", "sku", "barcode", "brand"]) {
    if (!productColumns.has(column)) throw new Error("shared_catalog_product_schema_mismatch");
  }
}

async function confirmProductionApply(options: Options): Promise<void> {
  if (!options.apply) return;
  if (options.environment !== "production") return;
  if (process.env.STOKSUZX_CATALOG_BACKFILL_APPROVED !== "YES") throw new Error("production_apply_requires_approval_environment_gate");
  if (!options.backupPath || options.backupPath === options.databasePath) throw new Error("production_apply_requires_separate_backup_path");
  const backup = await lstat(options.backupPath);
  if (!backup.isFile() || backup.isSymbolicLink() || backup.size < 4096) throw new Error("production_backup_not_verified");
  const [dbStat, backupStat] = await Promise.all([stat(options.databasePath), stat(options.backupPath)]);
  if (dbStat.dev === backupStat.dev && dbStat.ino === backupStat.ino) throw new Error("production_backup_must_be_distinct_file");
  if (!process.stdin.isTTY) throw new Error("production_apply_requires_interactive_confirmation");
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const phrase = await readline.question("Type APPLY SHARED CATALOG INDEX TO PRODUCTION to continue: ");
    if (phrase !== "APPLY SHARED CATALOG INDEX TO PRODUCTION") throw new Error("production_confirmation_mismatch");
  } finally {
    readline.close();
  }
}

type ProductRow = { rowId: number; id: string; name: string; category: string; subcategory: string; sku: string; barcode: string; brand: string };

async function main(): Promise<void> {
  const options = parseOptions();
  const path = await checkedDatabasePath(options);
  await confirmProductionApply(options);
  const db = new DatabaseSync(path, { readOnly: !options.apply, timeout: 250, allowExtension: false });
  const startedAt = Date.now();
  try {
    if (!options.apply) db.exec("PRAGMA query_only = ON");
    validateSchema(db);
    const state = db.prepare('SELECT "lastRowId", "completed" FROM "SharedCatalogIndexState" WHERE "id" = ?').get("products") as { lastRowId: number; completed: number } | undefined;
    if (!state) throw new Error("shared_catalog_index_state_missing");
    const plan = db.prepare('EXPLAIN QUERY PLAN SELECT rowid, id, name, category, subcategory, sku, barcode, brand FROM "Product" WHERE rowid > ? ORDER BY rowid ASC LIMIT ?').all(state.lastRowId, options.batchSize);
    const nextRows = db.prepare('SELECT rowid AS rowId, id, name, category, subcategory, sku, barcode, brand FROM "Product" WHERE rowid > ? ORDER BY rowid ASC LIMIT ?').all(state.lastRowId, Math.min(options.batchSize, options.maxProducts)) as ProductRow[];
    if (!options.apply) {
      process.stdout.write(`${JSON.stringify({ mode: "dry_run", environment: options.environment, productScanCount: nextRows.length, firstRowId: nextRows[0]?.rowId ?? null, lastRowId: nextRows.at(-1)?.rowId ?? state.lastRowId, checkpointLastRowId: state.lastRowId, checkpointComplete: Boolean(state.completed), queryPlan: plan })}\n`);
      return;
    }

    const deadline = startedAt + options.maxRuntimeSeconds * 1_000;
    let processed = 0;
    let checkpoint = state.lastRowId;
    while (processed < options.maxProducts && Date.now() < deadline) {
      const limit = Math.min(options.batchSize, options.maxProducts - processed);
      const rows = db.prepare('SELECT rowid AS rowId, id, name, category, subcategory, sku, barcode, brand FROM "Product" WHERE rowid > ? ORDER BY rowid ASC LIMIT ?').all(checkpoint, limit) as ProductRow[];
      if (rows.length === 0) break;
      db.exec("BEGIN IMMEDIATE");
      try {
        const fresh = db.prepare(`SELECT rowid AS rowId, id, name, category, subcategory, sku, barcode, brand FROM "Product" WHERE id IN (${rows.map(() => "?").join(",")}) ORDER BY rowid ASC`).all(...rows.map((row) => row.id)) as ProductRow[];
        const remove = db.prepare('DELETE FROM "SharedCatalogProductSearch" WHERE rowid = ?');
        const insert = db.prepare('INSERT INTO "SharedCatalogProductSearch" (rowid, productId, name, category, subcategory, sku, barcode, brand) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
        for (const row of fresh) {
          remove.run(row.rowId);
          insert.run(row.rowId, row.id, row.name, row.category, row.subcategory, row.sku, row.barcode, row.brand);
        }
        checkpoint = rows.at(-1)?.rowId ?? checkpoint;
        const more = db.prepare('SELECT 1 FROM "Product" WHERE rowid > ? LIMIT 1').get(checkpoint) !== undefined;
        db.prepare('UPDATE "SharedCatalogIndexState" SET "lastRowId" = ?, "completed" = ?, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = ?').run(checkpoint, more ? 0 : 1, "products");
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      processed += rows.length;
      process.stdout.write(`${JSON.stringify({ mode: "apply", environment: options.environment, indexedThisBatch: rows.length, totalThisRun: processed, checkpointLastRowId: checkpoint, elapsedMs: Date.now() - startedAt })}\n`);
      if (Date.now() < deadline) await new Promise((resolveDelay) => setTimeout(resolveDelay, options.delayMs));
    }
    const finalState = db.prepare('SELECT "lastRowId", "completed" FROM "SharedCatalogIndexState" WHERE "id" = ?').get("products") as { lastRowId: number; completed: number };
    process.stdout.write(`${JSON.stringify({ mode: "apply_complete", environment: options.environment, indexedThisRun: processed, checkpointLastRowId: finalState.lastRowId, checkpointComplete: Boolean(finalState.completed), stoppedBy: Date.now() >= deadline ? "runtime_limit" : processed >= options.maxProducts ? "run_limit" : "end_of_data" })}\n`);
  } finally {
    db.close();
  }
}

main().catch((error: unknown) => {
  const code = error instanceof Error ? error.message : "catalog_index_failed";
  process.stderr.write(`${JSON.stringify({ error: code })}\n`);
  process.exitCode = 1;
});
