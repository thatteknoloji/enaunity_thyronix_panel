import { createHmac, timingSafeEqual } from "node:crypto";

const MAX_CLOCK_SKEW_SECONDS = 60;
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT = 60;
const MAX_CONCURRENT = 3;
const MAX_REQUEST_TARGET_CHARS = 2_048;
const MAX_RESPONSE_BYTES = 1_500_000;
const ROUTE_PREFIX = "/v1/shared-catalog/";

export type CatalogServiceCredential = Readonly<{ keyId: string; secret: string }>;

export function readCatalogServiceCredential(env: NodeJS.ProcessEnv = process.env): CatalogServiceCredential | null {
  const keyId = env.STOKSUZX_CATALOG_KEY_ID?.trim();
  const secret = env.STOKSUZX_CATALOG_SECRET;
  if (!keyId && !secret) return null;
  if (!keyId || !secret || keyId.length > 120 || secret.length < 32) return null;
  return { keyId, secret };
}

function canonicalRequestTarget(request: Request): string | null {
  const url = new URL(request.url);
  const target = `${url.pathname}${url.search}`;
  if (target.length > MAX_REQUEST_TARGET_CHARS || !url.pathname.startsWith(ROUTE_PREFIX) || url.pathname.includes("..") || url.pathname.includes("\\")) return null;
  return target;
}

export function catalogRequestSignature(secret: string, timestamp: string, method: string, pathAndQuery: string): string {
  return createHmac("sha256", secret).update(`${timestamp}\n${method.toUpperCase()}\n${pathAndQuery}`).digest("hex");
}

export function verifyCatalogRequestSignature(input: {
  secret: string;
  timestamp: string;
  method: string;
  pathAndQuery: string;
  signature: string;
  nowMs?: number;
}): boolean {
  const timestamp = Number(input.timestamp);
  if (!Number.isSafeInteger(timestamp) || Math.abs(Math.floor((input.nowMs ?? Date.now()) / 1000) - timestamp) > MAX_CLOCK_SKEW_SECONDS) return false;
  if (!/^[a-f0-9]{64}$/i.test(input.signature)) return false;
  const expected = Buffer.from(catalogRequestSignature(input.secret, input.timestamp, input.method, input.pathAndQuery), "hex");
  const received = Buffer.from(input.signature, "hex");
  return received.length === expected.length && timingSafeEqual(received, expected);
}

/** Per-process service-key rate and concurrency limits. Never logs key, signature, URL query, or caller data. */
export class CatalogApiGate {
  private readonly windows = new Map<string, { startedAt: number; count: number }>();
  private active = 0;

  constructor(
    private readonly credential: CatalogServiceCredential | null = readCatalogServiceCredential(),
    private readonly now: () => number = Date.now,
    private readonly rateLimit = RATE_LIMIT,
    private readonly maxConcurrent = MAX_CONCURRENT,
  ) {}

  authorize(request: Request): { ok: true } | { ok: false; status: 401 | 429 | 503; code: string } {
    if (!this.credential) return { ok: false, status: 503, code: "catalog_service_unavailable" };
    if (request.method !== "GET") return { ok: false, status: 401, code: "catalog_access_denied" };
    const keyId = request.headers.get("x-catalog-key-id") ?? "";
    const timestamp = request.headers.get("x-catalog-timestamp") ?? "";
    const signature = request.headers.get("x-catalog-signature") ?? "";
    const pathAndQuery = canonicalRequestTarget(request);
    if (keyId !== this.credential.keyId || !pathAndQuery || !verifyCatalogRequestSignature({
      secret: this.credential.secret,
      timestamp,
      method: request.method,
      pathAndQuery,
      signature,
      nowMs: this.now(),
    })) return { ok: false, status: 401, code: "catalog_access_denied" };

    const now = this.now();
    let window = this.windows.get(keyId);
    if (!window || now - window.startedAt >= RATE_WINDOW_MS || now < window.startedAt) {
      window = { startedAt: now, count: 0 };
      this.windows.set(keyId, window);
    }
    if (window.count >= this.rateLimit) return { ok: false, status: 429, code: "catalog_rate_limited" };
    window.count += 1;
    return { ok: true };
  }

  enter(): boolean {
    if (this.active >= this.maxConcurrent) return false;
    this.active += 1;
    return true;
  }

  leave(): void {
    this.active = Math.max(0, this.active - 1);
  }
}

export const catalogApiGate = new CatalogApiGate();

export function catalogApiResponse(body: unknown, status = 200): Response {
  const headers = new Headers({
    "Cache-Control": "no-store, max-age=0",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  let json: string;
  try { json = JSON.stringify(body); } catch { return new Response(null, { status: 500, headers }); }
  const bytes = Buffer.byteLength(json, "utf8");
  if (bytes > MAX_RESPONSE_BYTES) {
    const fallback = JSON.stringify({ error: "catalog_response_too_large" });
    headers.set("Content-Type", "application/json; charset=utf-8");
    return new Response(fallback, { status: 500, headers });
  }
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(json, { status, headers });
}
