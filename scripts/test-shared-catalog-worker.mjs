import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const dbPath = process.env.STOKSUZX_TEST_CATALOG_DB_PATH ?? "/tmp/stoksuzx-ena-staging/ena-shared-catalog-staging.sqlite";
const secret = randomBytes(32).toString("hex");
const keyId = `isolated-${randomBytes(8).toString("hex")}`;
const port = await new Promise((resolvePort, reject) => {
  const probe = createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const address = probe.address();
    if (!address || typeof address === "string") return reject(new Error("port_probe_failed"));
    const value = address.port;
    probe.close((error) => error ? reject(error) : resolvePort(value));
  });
});
const prefix = `${dbPath}`;
const fileNamesBefore = (await readdir(dirname(dbPath))).filter((name) => name.startsWith(`${dbPath.split("/").at(-1)}`)).sort();
const snapshots = await Promise.all(fileNamesBefore.map(async (name) => {
  const path = join(dirname(dbPath), name);
  const [bytes, info] = await Promise.all([readFile(path), stat(path)]);
  return [name, info.size, info.mtimeMs, createHash("sha256").update(bytes).digest("hex")];
}));
const child = spawn(process.execPath, [join(repo, "dist/shared-catalog-worker/scripts/shared-catalog-worker.js")], {
  cwd: repo,
  env: {
    ...process.env,
    STOKSUZX_SHARED_CATALOG_DB_PATH: dbPath,
    STOKSUZX_CATALOG_KEY_ID: keyId,
    STOKSUZX_CATALOG_SECRET: secret,
    STOKSUZX_CATALOG_BIND_HOST: "127.0.0.1",
    STOKSUZX_CATALOG_PORT: String(port),
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let childOutput = "";
child.stdout.on("data", (chunk) => { childOutput += chunk.toString(); });
child.stderr.on("data", (chunk) => { childOutput += chunk.toString(); });
const base = `http://127.0.0.1:${port}`;
function signature(timestamp, method, pathAndQuery) {
  return createHmac("sha256", secret).update(`${timestamp}\n${method}\n${pathAndQuery}`).digest("hex");
}
async function signed(pathAndQuery, credentials = true) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  return fetch(new URL(pathAndQuery, base), {
    headers: credentials ? {
      "x-catalog-key-id": keyId,
      "x-catalog-timestamp": timestamp,
      "x-catalog-signature": signature(timestamp, "GET", pathAndQuery),
    } : {},
    signal: AbortSignal.timeout(2_500),
  });
}
try {
  let ready = false;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (child.exitCode !== null) throw new Error("worker_exited_before_ready");
    try {
      const response = await signed("/v1/shared-catalog/health");
      if (response.status === 200) { ready = true; break; }
    } catch { /* bounded readiness polling against the isolated process only */ }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  }
  assert.equal(ready, true, `worker failed to become ready: ${childOutput}`);
  assert.equal((await signed("/v1/shared-catalog/health", false)).status, 401);
  assert.equal((await signed("/v1/shared-catalog/health", true)).status, 200);
  const categoriesResponse = await signed("/v1/shared-catalog/categories?limit=20");
  assert.equal(categoriesResponse.status, 200);
  const categories = (await categoriesResponse.json()).items;
  assert.ok(Array.isArray(categories));
  const listResponse = await signed("/v1/shared-catalog/products?limit=5");
  assert.equal(listResponse.status, 200);
  const listed = await listResponse.json();
  assert.ok(Array.isArray(listed.items));
  assert.ok(listed.items.length <= 5);
  if (listed.items[0]?.sourceProductId) {
    const productId = encodeURIComponent(listed.items[0].sourceProductId);
    assert.equal((await signed(`/v1/shared-catalog/products/${productId}`)).status, 200);
    const variants = await signed(`/v1/shared-catalog/products/${productId}/variants?limit=5`);
    assert.equal(variants.status, 200);
    assert.ok((await variants.json()).items.length <= 5);
  }
  assert.equal((await signed("/v1/shared-catalog/products?limit=51")).status, 400);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const postSignature = signature(timestamp, "POST", "/v1/shared-catalog/health");
  const post = await fetch(new URL("/v1/shared-catalog/health", base), { method: "POST", headers: { "x-catalog-key-id": keyId, "x-catalog-timestamp": timestamp, "x-catalog-signature": postSignature } });
  assert.equal(post.status, 401);
  assert.equal((await signed("/v1/shared-catalog/products?limit=5", false)).status, 401);
  const afterNames = (await readdir(dirname(dbPath))).filter((name) => name.startsWith(prefix.split("/").at(-1))).sort();
  assert.deepEqual(afterNames, fileNamesBefore, "read-only worker created or removed SQLite sidecar files");
  const after = await Promise.all(afterNames.map(async (name) => {
    const path = join(dirname(dbPath), name);
    const [bytes, info] = await Promise.all([readFile(path), stat(path)]);
    return [name, info.size, info.mtimeMs, createHash("sha256").update(bytes).digest("hex")];
  }));
  assert.deepEqual(after, snapshots, "read-only worker modified the SQLite database or sidecars");
  process.stdout.write(JSON.stringify({ status: "PASS", categories: categories.length, products: listed.items.length, sourceDetailAndVariants: Boolean(listed.items[0]?.sourceProductId), unauthorized: 401, pageBound: 400, databaseUnchanged: true }) + "\n");
} finally {
  child.kill("SIGTERM");
  await new Promise((resolveExit) => child.once("exit", resolveExit));
}
