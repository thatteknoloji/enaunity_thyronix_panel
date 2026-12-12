import { Prisma, PrismaClient } from "@prisma/client";
import { lstat, realpath } from "node:fs/promises";
import { resolve } from "node:path";

const batchSize = Math.min(250, Math.max(25, Number(process.env.SHARED_CATALOG_INDEX_BATCH ?? 150)));
const databaseUrl = process.env.DATABASE_URL ?? "";
const approvedDbPath = resolve("/tmp/stoksuzx-ena-staging/ena-shared-catalog-staging.sqlite");

if (process.env.SHARED_CATALOG_STAGING !== "1") throw new Error("Refusing index backfill: set SHARED_CATALOG_STAGING=1 only for an isolated fixture.");
if (!databaseUrl.startsWith("file:")) throw new Error("Refusing index backfill: only an isolated SQLite fixture is accepted.");
const dbPath = resolve(databaseUrl.slice("file:".length).split("?")[0] ?? "");
if (dbPath !== approvedDbPath) throw new Error("Refusing index backfill: only the explicitly approved isolated fixture path is accepted.");
const dbStat = await lstat(dbPath);
if (!dbStat.isFile() || dbStat.isSymbolicLink() || await realpath(dbPath) !== await realpath(approvedDbPath)) throw new Error("Refusing index backfill: fixture must be a regular file at the approved path.");

type ProductIndexRow = { rowId: number; id: string; name: string; category: string; subcategory: string; sku: string; barcode: string; brand: string };
const prisma = new PrismaClient();

async function main() {
  let state = await prisma.sharedCatalogIndexState.findUnique({ where: { id: "products" } });
  if (!state) state = await prisma.sharedCatalogIndexState.create({ data: { id: "products", lastRowId: 0, completed: false } });
  if (state.completed) {
    console.log(JSON.stringify({ state: "already_complete", lastRowId: state.lastRowId }));
    return;
  }

  let indexed = 0;
  for (;;) {
    const current = state;
    const rows = await prisma.$queryRaw<ProductIndexRow[]>(Prisma.sql`
      SELECT rowid AS rowId, id, name, category, subcategory, sku, barcode, brand
      FROM Product WHERE rowid > ${current.lastRowId}
      ORDER BY rowid ASC LIMIT ${batchSize}
    `);
    await prisma.$transaction(async (tx) => {
      // Re-read selected IDs inside the write transaction. Product updates that
      // occurred after the page scan must not be overwritten by stale FTS data.
      const ids = rows.map((row) => row.id);
      const freshRows = ids.length ? await tx.$queryRaw<ProductIndexRow[]>(Prisma.sql`
        SELECT rowid AS rowId, id, name, category, subcategory, sku, barcode, brand
        FROM Product WHERE id IN (${Prisma.join(ids)}) ORDER BY rowid ASC
      `) : [];
      for (const row of freshRows) {
        await tx.$executeRaw(Prisma.sql`DELETE FROM SharedCatalogProductSearch WHERE rowid = ${row.rowId}`);
        await tx.$executeRaw(Prisma.sql`
          INSERT INTO SharedCatalogProductSearch (rowid, productId, name, category, subcategory, sku, barcode, brand)
          VALUES (${row.rowId}, ${row.id}, ${row.name}, ${row.category}, ${row.subcategory}, ${row.sku}, ${row.barcode}, ${row.brand})
        `);
      }
      const lastRowId = rows.at(-1)?.rowId ?? current.lastRowId;
      await tx.sharedCatalogIndexState.update({
        where: { id: "products" },
        data: { lastRowId, completed: rows.length < batchSize },
      });
    });
    indexed += rows.length;
    state = await prisma.sharedCatalogIndexState.findUniqueOrThrow({ where: { id: "products" } });
    console.log(JSON.stringify({ indexedThisBatch: rows.length, totalThisRun: indexed, lastRowId: state.lastRowId, completed: state.completed }));
    if (state.completed) break;
    // Yield between small write batches so this staging-only utility does not monopolize SQLite.
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 40));
  }
}

main().finally(() => prisma.$disconnect());
