import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync, backup } from "node:sqlite";
import { spawnSync } from "node:child_process";

const repo = fileURLToPath(new URL("..", import.meta.url));
const source = process.env.STOKSUZX_TEST_CATALOG_DB_PATH ?? "/tmp/stoksuzx-ena-staging/ena-shared-catalog-staging.sqlite";
await mkdir("/tmp/stoksuzx-shared-catalog-fixtures", { recursive: true, mode: 0o700 });
const fixtureRoot = await realpath("/tmp/stoksuzx-shared-catalog-fixtures");
const directory = await mkdtemp(join(fixtureRoot, "backfill-run-"));
const fixture = join(directory, "backfill-fixture.sqlite");
const tool = join(repo, "dist/shared-catalog-worker/scripts/backfill-stoksuzx-catalog-search.js");
const sourceDb = new DatabaseSync(source, { readOnly: true, timeout: 250, allowExtension: false });
let fixtureDb;
try {
  await backup(sourceDb, fixture);
} finally {
  sourceDb.close();
}
fixtureDb = new DatabaseSync(fixture, { timeout: 250, allowExtension: false });
try {
  fixtureDb.exec('DELETE FROM "SharedCatalogProductSearch"; UPDATE "SharedCatalogIndexState" SET "lastRowId"=0,"completed"=0 WHERE "id"=\'products\'');
} finally {
  fixtureDb.close();
}

async function checksum() {
  const [bytes, info] = await Promise.all([readFile(fixture), stat(fixture)]);
  return { hash: createHash("sha256").update(bytes).digest("hex"), size: info.size, mtime: info.mtimeMs };
}
function run(args) {
  return spawnSync(process.execPath, [tool, `--database-path=${fixture}`, `--environment=fixture`, ...args], { encoding: "utf8", timeout: 15_000 });
}

try {
  const beforeDryRun = await checksum();
  const dryRun = run(["--dry-run", "--batch-size=25", "--max-products=2"]);
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.equal(JSON.parse(dryRun.stdout.trim()).mode, "dry_run");
  assert.deepEqual(await checksum(), beforeDryRun, "dry-run modified fixture DB");

  const first = run(["--apply", "--max-products=2", "--batch-size=25", "--delay-ms=40", "--max-runtime-seconds=5"]);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /"checkpointLastRowId":2/);
  assert.match(first.stdout, /"stoppedBy":"run_limit"/);
  const second = run(["--apply", "--max-products=2", "--batch-size=25", "--delay-ms=40", "--max-runtime-seconds=5"]);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /"checkpointLastRowId":3/);
  assert.match(second.stdout, /"checkpointComplete":true/);

  const productionGate = spawnSync(process.execPath, [tool, `--database-path=${fixture}`, "--environment=production", "--apply", "--max-products=1", "--backup-path=/tmp/not-a-real-backup"], { encoding: "utf8", timeout: 15_000 });
  assert.notEqual(productionGate.status, 0);
  assert.match(productionGate.stderr, /production_path_not_allowed/);

  const verify = new DatabaseSync(fixture, { readOnly: true, timeout: 250, allowExtension: false });
  try {
    assert.equal((verify.prepare('SELECT COUNT(*) AS n FROM "SharedCatalogProductSearch"').get()).n, 3);
    assert.equal(verify.prepare('SELECT "lastRowId","completed" FROM "SharedCatalogIndexState" WHERE "id"=?').get("products").completed, 1);
  } finally { verify.close(); }
  process.stdout.write(JSON.stringify({ status: "PASS", dryRunUnchanged: true, resumableBatches: 2, indexedRows: 3, productionFixtureGuard: "blocked" }) + "\n");
} finally {
  await rm(directory, { recursive: true, force: true });
}
