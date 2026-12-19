/**
 * tungtungtungsahur — BitChord / ReChord music add-on
 * Cloudflare Worker (single file, no dependencies)
 *
 * Wraps the upstream API at https://gaury.dev (override with env.UPSTREAM_BASE_URL)
 * and is tuned for Cloudflare's Free tier (100,000 requests/day):
 *
 *   GET /manifest.json   -> static manifest              (cached 24 h)
 *   GET /search?...      -> upstream /search JSON        (cached  6 h)
 *   GET /stream?...      -> upstream /stream JSON        (cached 30 min)
 *
 * Every route also works with a token prefix: /:token/manifest.json,
 * /:token/search, /:token/stream. The token is accepted but never forwarded
 * upstream and is not part of the cache key, so all tokens share one cache.
 *
 * Audio bytes are NEVER proxied: /stream only returns the upstream JSON that
 * contains the direct CDN URL, and the client streams straight from that host.
 *
 * Deploy notes:
 *   - wrangler.toml: name = "tungtungtungsahur", main = "worker.js",
 *     compatibility_date = "2024-09-01"
 *   - Optional var: UPSTREAM_BASE_URL = "https://gaury.dev"
 *   - caches.default only stores entries on custom domains / routes
 *     (it is a no-op on *.workers.dev), so attach a custom domain for caching.
 */

const DEFAULT_UPSTREAM = "https://gaury.dev";
const DEFAULT_QUALITY = "HI_RES_LOSSLESS";
const UPSTREAM_TIMEOUT_MS = 15000;
const CACHE_VERSION = "v1"; // bump to invalidate every cached entry at once

// Edge cache lifetimes (seconds)
const TTL = {
  manifest: 86400, // 24 hours
  search: 21600, // 6 hours
  stream: 1800, // 30 minutes
};

const ENDPOINTS = new Set(["manifest.json", "search", "stream"]);

const MANIFEST = {
  id: "music.tungtungtungsahur.hires",
  name: "tungtungtungsahur",
  version: "1.0.0-beta.11",
  icon: "https://gaury.dev",
  resources: ["search", "stream"],
  settings: [
    {
      key: "quality",
      type: "select",
      label: "Audio quality",
      default: "HI_RES_LOSSLESS",
      options: [
        { value: "AUTO_LOSSLESS", label: "Best Available · Auto" },
        { value: "HI_RES_LOSSLESS", label: "Max · Hi-Res" },
        { value: "DOLBY_ATMOS", label: "Dolby Atmos · Spatial" },
        { value: "LOSSLESS", label: "High · Lossless" },
        { value: "HIGH", label: "Low · 320 kbps" },
      ],
    },
    {
      key: "atmos",
      type: "select",
      label: "Dolby Atmos",
      options: [{ value: "off", label: "Off" }],
    },
  ],
  allowDownloads: 1,
  bitchordAuth: false,
  checkValidLossless: 1,
};
const MANIFEST_BODY = JSON.stringify(MANIFEST);

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Expose-Headers": "X-Cache",
  "Access-Control-Max-Age": "86400",
};

export default {
  async fetch(request, env, ctx) {
    // CORS preflight
    if (request.method === "OPTIONS") {
      const headers = { ...CORS_HEADERS };
      const requested = request.headers.get("Access-Control-Request-Headers");
      if (requested) headers["Access-Control-Allow-Headers"] = requested;
      return new Response(null, { status: 204, headers });
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return errorResponse(405, "method_not_allowed", "Only GET, HEAD and OPTIONS are supported.", {
        Allow: "GET, HEAD, OPTIONS",
      });
    }

    const url = new URL(request.url);
    const endpoint = parseRoute(url.pathname);
    if (!endpoint) {
      return errorResponse(
        404,
        "not_found",
        "Unknown route. Use /manifest.json, /search or /stream (optionally prefixed with /:token)."
      );
    }

    try {
      switch (endpoint) {
        case "manifest.json":
          return await cached(request, ctx, {
            cachePath: `/__cache/${CACHE_VERSION}/manifest`,
            produce: () =>
              new Response(MANIFEST_BODY, {
                status: 200,
                headers: jsonHeaders(TTL.manifest),
              }),
          });

        case "search": {
          const params = sortedParams(url.searchParams);
          return await cached(request, ctx, {
            cachePath: `/__cache/${CACHE_VERSION}/search?${params}`,
            produce: () => fetchUpstream(env, "/search", params, TTL.search),
          });
        }

        case "stream": {
          const raw = new URLSearchParams(url.searchParams);
          if (!raw.get("quality")) raw.set("quality", DEFAULT_QUALITY);
          const params = sortedParams(raw);
          return await cached(request, ctx, {
            cachePath: `/__cache/${CACHE_VERSION}/stream?${params}`,
            produce: () => fetchUpstream(env, "/stream", params, TTL.stream),
          });
        }
      }
    } catch (err) {
      return errorResponse(500, "internal_error", "Unexpected error while handling the request.");
    }

    return errorResponse(404, "not_found", "Unknown route.");
  },
};

/* ------------------------------ routing ------------------------------ */

// "/search" or "/:token/search" -> "search"; anything else -> null
function parseRoute(pathname) {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length === 1 && ENDPOINTS.has(parts[0])) return parts[0];
  if (parts.length === 2 && ENDPOINTS.has(parts[1])) return parts[1];
  return null;
}

// Alphabetically sorted (key, then value) query string, for stable cache keys
function sortedParams(searchParams) {
  const entries = [...searchParams.entries()].sort(([ak, av], [bk, bv]) =>
    ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0
  );
  return new URLSearchParams(entries).toString();
}

/* ------------------------------ caching ------------------------------ */

async function cached(request, ctx, { cachePath, produce }) {
  const cache = caches.default;
  const cacheKey = new Request(new URL(cachePath, request.url).toString(), { method: "GET" });

  const hit = await cache.match(cacheKey);
  if (hit) return rewrap(hit, { "X-Cache": "HIT" });

  const fresh = await produce();

  // Only successful responses are cached; errors are always retried upstream.
  if (fresh.status === 200) {
    ctx.waitUntil(cache.put(cacheKey, fresh.clone()));
  }
  return rewrap(fresh, { "X-Cache": "MISS" });
}

/* ------------------------------ upstream ------------------------------ */

function upstreamBase(env) {
  const configured = env && env.UPSTREAM_BASE_URL;
  if (configured) {
    try {
      const u = new URL(configured);
      if (u.protocol === "https:" || u.protocol === "http:") {
        return u.toString().replace(/\/+$/, "");
      }
    } catch (_) {
      /* fall through to default */
    }
  }
  return DEFAULT_UPSTREAM;
}

async function fetchUpstream(env, path, query, ttl) {
  const target = `${upstreamBase(env)}${path}${query ? `?${query}` : ""}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  let status;
  let text;
  try {
    const res = await fetch(target, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    status = res.status;
    text = await res.text();
  } catch (err) {
    const timedOut = err && err.name === "AbortError";
    return errorResponse(
      timedOut ? 504 : 502,
      timedOut ? "upstream_timeout" : "upstream_unreachable",
      timedOut ? "The upstream server took too long to respond." : "Could not reach the upstream server."
    );
  } finally {
    clearTimeout(timer);
  }

  if (status < 200 || status >= 300) {
    // Pass 4xx through (bad query, rate limit, not found); map 5xx to 502.
    const out = status >= 400 && status < 500 ? status : 502;
    return errorResponse(out, "upstream_error", extractMessage(text) || `Upstream responded with HTTP ${status}.`, {}, {
      upstreamStatus: status,
    });
  }

  try {
    JSON.parse(text);
  } catch (_) {
    return errorResponse(502, "upstream_invalid_response", "Upstream returned a response that is not valid JSON.", {}, {
      upstreamStatus: status,
    });
  }

  return new Response(text, { status: 200, headers: jsonHeaders(ttl) });
}

function extractMessage(text) {
  try {
    const data = JSON.parse(text);
    const msg = data && (data.error || data.message || data.detail);
    if (typeof msg === "string") return msg.slice(0, 300);
    if (msg && typeof msg.message === "string") return msg.message.slice(0, 300);
  } catch (_) {
    /* not JSON */
  }
  return "";
}

/* ------------------------------ responses ------------------------------ */

function jsonHeaders(maxAge) {
  return {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": `public, max-age=${maxAge}`,
    ...CORS_HEADERS,
  };
}

function errorResponse(status, code, message, extraHeaders = {}, extraBody = {}) {
  return new Response(JSON.stringify({ error: code, message, ...extraBody }), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

// Responses from fetch()/cache.match() can have immutable headers; copy before editing.
function rewrap(response, extra) {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
