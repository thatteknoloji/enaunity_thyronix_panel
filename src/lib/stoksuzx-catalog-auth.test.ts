import assert from "node:assert/strict";
import test from "node:test";
import { CatalogApiGate, catalogRequestSignature, verifyCatalogRequestSignature } from "./stoksuzx-catalog-auth";

const credential = { keyId: "fixture-readonly", secret: "s".repeat(48) };
const now = Date.parse("2026-12-12T12:00:00.000Z");

function request(path = "/v1/shared-catalog/health", method = "GET", timestamp = String(Math.floor(now / 1000))) {
  const target = new URL(path, "https://ena-staging.invalid");
  const canonical = `${target.pathname}${target.search}`;
  return new Request(target, {
    method,
    headers: {
      "x-catalog-key-id": credential.keyId,
      "x-catalog-timestamp": timestamp,
      "x-catalog-signature": catalogRequestSignature(credential.secret, timestamp, method, canonical),
    },
  });
}

test("accepts only a fresh signed read request in the shared catalog path", () => {
  const gate = new CatalogApiGate(credential, () => now);
  assert.deepEqual(gate.authorize(request("/v1/shared-catalog/products?limit=25")), { ok: true });
  assert.equal(gate.authorize(request("/api/products" )).ok, false);
  assert.equal(gate.authorize(request("/v1/shared-catalog/health", "POST")).ok, false);
});

test("rejects modified signatures, wrong keys, and stale timestamps", () => {
  assert.equal(verifyCatalogRequestSignature({ secret: credential.secret, timestamp: "1", method: "GET", pathAndQuery: "/v1/shared-catalog/health", signature: "0".repeat(64), nowMs: now }), false);
  const gate = new CatalogApiGate(credential, () => now);
  const signed = request();
  const changed = new Request("https://ena-staging.invalid/v1/shared-catalog/categories", { headers: signed.headers });
  assert.equal(gate.authorize(changed).ok, false);
  assert.equal(gate.authorize(request("/v1/shared-catalog/health", "GET", "1")).ok, false);
});

test("enforces per-key request and concurrent work limits", () => {
  const gate = new CatalogApiGate(credential, () => now, 2, 1);
  assert.equal(gate.authorize(request()).ok, true);
  assert.equal(gate.authorize(request()).ok, true);
  assert.equal(gate.authorize(request()).ok, false);
  assert.equal(gate.enter(), true);
  assert.equal(gate.enter(), false);
  gate.leave();
  assert.equal(gate.enter(), true);
});
