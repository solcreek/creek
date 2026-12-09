interface Env {
  DISPATCHER: {
    get(
      name: string,
      metadata?: Record<string, unknown>,
      options?: { limits?: { cpuMs?: number; subRequests?: number } },
    ): { fetch(request: Request): Promise<Response> };
  };
  DB: D1Database;
  KV: KVNamespace;
  SANDBOX_DOMAIN: string;
}

// --- Per-request limits ---
// Sandboxes are anonymous, so they get their own ceiling below the free plan's
// (dispatch-worker's PLAN_LIMITS) rather than sharing it. 1,000 ms covers a
// typical SSR render including a cold start: across production user workers
// (30 days to 2026-10-07) a typical SSR app's CPU p99 ran 50–400 ms. The
// heaviest app (p99 1.9 s) can hit it, which a 60-minute preview can live
// with. The old 10 ms was Cloudflare's doc example and failed every SSR route.
// 50 subrequests (which include D1/KV/R2 binding calls) is Workers Free's
// default.
export const SANDBOX_LIMITS = { cpuMs: 1_000, subRequests: 50 } as const;

// --- Preload Link header extraction ---

/**
 * Extract preload candidates from an HTML string — looks for
 * `<link rel="stylesheet">` and `<script type="module" src=...>`
 * tags and returns a list of values suitable for an HTTP `Link:`
 * header like `</_astro/abc.css>; rel=preload; as=style`.
 *
 * Only same-origin paths (starting with `/`) are emitted. Cross-origin
 * and protocol-relative URLs are skipped — they would open CORS
 * questions and the browser may reject the hint anyway.
 *
 * Cloudflare's Early Hints zone feature reads these Link headers off
 * the cached response and replays them as an HTTP 103 interim
 * response on subsequent requests, so the browser can start fetching
 * the critical assets before the origin has even started computing
 * the final HTML. For the very first visitor there is no cached
 * response yet, but the Link headers on the 200 response are still
 * parsed by modern browsers as preload hints arriving ahead of the
 * HTML body — a smaller but non-zero win.
 *
 * The hint list is capped at MAX_PRELOAD_HINTS to bound Link header
 * size and because browsers rate-limit preload hints anyway.
 */
const MAX_PRELOAD_HINTS = 20;
const CSS_LINK_RE =
  /<link\b[^>]*\brel\s*=\s*["']stylesheet["'][^>]*\bhref\s*=\s*["']([^"']+)["']/gi;
const MODULE_SCRIPT_RE =
  /<script\b[^>]*\btype\s*=\s*["']module["'][^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;

export function extractPreloadLinks(html: string): string[] {
  const hints: string[] = [];

  const pushHint = (url: string, as: string) => {
    if (hints.length >= MAX_PRELOAD_HINTS) return;
    if (!url.startsWith("/") || url.startsWith("//")) return; // same-origin only
    hints.push(`<${url}>; rel=preload; as=${as}`);
  };

  // Reset lastIndex because these regex instances are module-level
  CSS_LINK_RE.lastIndex = 0;
  MODULE_SCRIPT_RE.lastIndex = 0;

  let m: RegExpExecArray | null;
  while ((m = CSS_LINK_RE.exec(html)) !== null) {
    pushHint(m[1], "style");
  }
  while ((m = MODULE_SCRIPT_RE.exec(html)) !== null) {
    pushHint(m[1], "script");
  }

  return hints;
}

// --- Cache-Control derivation ---

/**
 * Framework build-output directories where every file is content-hashed
 * in its filename — the URL itself is content-addressed so the response
 * can safely be cached forever.
 */
const FINGERPRINTED_PATH_RE = /^\/_(astro|next\/static|app\/immutable|nuxt|svelte-kit)\//;

/**
 * Derive the Cache-Control header for a sandbox response based on the
 * request path and response Content-Type.
 *
 * We override whatever the user worker returned because:
 *
 * 1. Sandbox responses share an edge cache namespace scoped by Host,
 *    so caching must be predictable across the 60-minute sandbox life.
 * 2. Most user workers don't set Cache-Control explicitly, so without
 *    an override we'd inherit whichever defaults the Static Assets
 *    tier happened to apply — which varies by framework.
 * 3. Asset classes deserve very different TTLs — fingerprinted build
 *    output can live forever (avoiding FOUC on first visit from any
 *    edge), HTML must stay fresh enough for sandbox updates, and
 *    everything else falls in between.
 */
export function deriveCacheControl(pathname: string, contentType: string): string {
  if (FINGERPRINTED_PATH_RE.test(pathname)) {
    // Content-addressed paths — filename contains the content hash so
    // what's served at this exact URL can never change.
    return "public, max-age=31536000, immutable";
  }
  if (contentType.startsWith("text/html")) {
    // HTML may change within a sandbox's 60-minute TTL if the user
    // re-deploys to the same sandbox ID. Keep the window tight.
    return "public, max-age=60, s-maxage=60";
  }
  // Everything else — favicons, non-fingerprinted images or fonts,
  // robots.txt, sitemaps, etc. Safe to cache for an hour given the
  // 60-minute sandbox lifetime.
  return "public, max-age=3600, s-maxage=3600";
}

// --- Cross-sandbox cookie isolation ---
// All sandboxes share the creeksandbox.com registrable domain, so a
// Domain-scoped cookie from one sandbox would otherwise reach siblings.
// Narrow every Set-Cookie to host-only; preserve the cookie, never drop it
// (CF strips Set-Cookie from `public`-cached responses — see the EmDash
// regression that the Cache-Control guard above protects against).

/** True if a Set-Cookie value carries an explicit `Domain=` attribute. */
export function cookieHasDomain(setCookie: string): boolean {
  return setCookie
    .split(";")
    .slice(1)
    .some((seg) => seg.trim().split("=", 1)[0].trim().toLowerCase() === "domain");
}

/** Drop the `Domain=...` attribute, forcing the cookie host-only. */
export function stripCookieDomain(setCookie: string): string {
  return setCookie
    .split(";")
    .filter((seg, i) => i === 0 || seg.trim().split("=", 1)[0].trim().toLowerCase() !== "domain")
    .map((seg) => seg.trim())
    .join("; ");
}

/** Narrow every Set-Cookie Domain attribute on `headers` to host-only, in place. */
export function narrowSetCookieDomains(headers: Headers): void {
  const setCookies = headers.getSetCookie();
  if (!setCookies.some(cookieHasDomain)) return;
  headers.delete("Set-Cookie");
  for (const cookie of setCookies) {
    headers.append("Set-Cookie", cookieHasDomain(cookie) ? stripCookieDomain(cookie) : cookie);
  }
}

// --- MIME type inference ---
// WfP Static Assets does not set Content-Type on responses; the table is
// shared with the production dispatcher (@solcreek/deploy-core/content-type).

// --- Main handler ---

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const hostname = url.hostname;
    const domain = env.SANDBOX_DOMAIN;

    // Extract sandbox ID from hostname: {sandboxId}.creeksandbox.com
    const suffix = `.${domain}`;
    if (!hostname.endsWith(suffix)) {
      return Response.json({ error: "not_found", message: "Unknown hostname" }, { status: 404 });
    }

    const sandboxId = hostname.slice(0, -suffix.length);
    if (!sandboxId || sandboxId.includes(".")) {
      return Response.json(
        { error: "not_found", message: "Invalid sandbox hostname" },
        { status: 404 },
      );
    }

    // Anonymous sandboxes are disabled — cut off serving immediately without
    // touching D1, KV, or dispatching to any user worker.
    return new Response(disabledPage(), {
      status: 410,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
      },
    });
  },
};

function disabledPage(): string {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Sandbox Disabled — Creek</title>
<style>body{font-family:system-ui,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#0a0a0a;color:#eee;}
.card{text-align:center;padding:2rem;max-width:440px;}
h1{font-size:1.5rem;margin-bottom:0.5rem;}
p{color:#888;margin:0.5rem 0;line-height:1.5;}
a{color:#2563eb;text-decoration:none;}
.btn{display:inline-block;background:#2563eb;color:#fff;padding:8px 20px;border-radius:8px;margin-top:1rem;font-weight:500;}
</style></head>
<body><div class="card">
<h1>Anonymous Sandboxes Disabled</h1>
<p>Anonymous sandbox previews have been disabled.</p>
<p>Sign in to deploy your own projects permanently.</p>
<a href="https://app.creek.dev/login" class="btn">Sign in to Creek &rarr;</a>
</div></body></html>`;
}
