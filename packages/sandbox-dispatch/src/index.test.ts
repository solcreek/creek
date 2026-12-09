import { describe, test, expect } from "vitest";
import worker, {
  deriveCacheControl,
  extractPreloadLinks,
  narrowSetCookieDomains,
  SANDBOX_LIMITS,
} from "./index.js";

function createSpyDispatcher() {
  const calls: string[] = [];
  return {
    calls,
    get(name: string) {
      calls.push(name);
      return {
        async fetch(): Promise<Response> {
          throw new Error("DISPATCHER must not be invoked");
        },
      };
    },
  };
}

function createSpyDB() {
  const calls: string[] = [];
  return {
    calls,
    db: {
      prepare(sql: string) {
        calls.push(sql);
        return this;
      },
    },
  };
}

function createSpyKV() {
  const calls: string[] = [];
  return {
    calls,
    kv: {
      async get(key: string) {
        calls.push(key);
        return null;
      },
      async put(key: string) {
        calls.push(key);
      },
    },
  };
}

function createEnv() {
  const d1 = createSpyDB();
  const kv = createSpyKV();
  const dispatcher = createSpyDispatcher();
  return {
    env: {
      DISPATCHER: dispatcher as any,
      DB: d1.db as any,
      KV: kv.kv as any,
      SANDBOX_DOMAIN: "creeksandbox.com",
    },
    d1,
    kv,
    dispatcher,
  };
}

describe("sandbox-dispatch worker (anonymous sandboxes disabled)", () => {
  test("returns 404 for unknown hostname", async () => {
    const { env, d1, kv, dispatcher } = createEnv();
    const res = await worker.fetch(new Request("https://example.com/"), env);
    expect(res.status).toBe(404);
    expect(d1.calls).toHaveLength(0);
    expect(kv.calls).toHaveLength(0);
    expect(dispatcher.calls).toHaveLength(0);
  });

  test("returns 404 for invalid sandbox id (contains dot)", async () => {
    const { env, d1, kv, dispatcher } = createEnv();
    const res = await worker.fetch(new Request("https://foo.bar.creeksandbox.com/"), env);
    expect(res.status).toBe(404);
    expect(d1.calls).toHaveLength(0);
    expect(kv.calls).toHaveLength(0);
    expect(dispatcher.calls).toHaveLength(0);
  });

  test("immediately returns 410 Gone for valid sandbox hostnames without touching DB, KV, or DISPATCHER", async () => {
    const { env, d1, kv, dispatcher } = createEnv();
    const res = await worker.fetch(new Request("https://abc12345.creeksandbox.com/any/path"), env);
    expect(res.status).toBe(410);
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    const html = await res.text();
    expect(html).toContain("https://app.creek.dev/login");
    expect(d1.calls).toHaveLength(0);
    expect(kv.calls).toHaveLength(0);
    expect(dispatcher.calls).toHaveLength(0);
  });

  test("keeps SANDBOX_LIMITS exported for reference", () => {
    expect(SANDBOX_LIMITS.cpuMs).toBeGreaterThanOrEqual(1_000);
    expect(SANDBOX_LIMITS.cpuMs).toBeLessThan(5_000);
    expect(SANDBOX_LIMITS.subRequests).toBeGreaterThanOrEqual(50);
  });
});

describe("deriveCacheControl", () => {
  test("fingerprinted Astro build path → 1 year immutable", () => {
    expect(deriveCacheControl("/_astro/about.x6foEjjJ.css", "text/css; charset=utf-8")).toBe(
      "public, max-age=31536000, immutable",
    );
  });

  test("fingerprinted Next.js static path → 1 year immutable", () => {
    expect(deriveCacheControl("/_next/static/chunks/abc123.js", "text/javascript")).toBe(
      "public, max-age=31536000, immutable",
    );
  });

  test("fingerprinted SvelteKit immutable path → 1 year immutable", () => {
    expect(deriveCacheControl("/_app/immutable/chunks/entry.XYZ.js", "text/javascript")).toBe(
      "public, max-age=31536000, immutable",
    );
  });

  test("fingerprinted Nuxt path → 1 year immutable", () => {
    expect(deriveCacheControl("/_nuxt/entry.abc.js", "text/javascript")).toBe(
      "public, max-age=31536000, immutable",
    );
  });

  test("HTML response → 60 second cache", () => {
    expect(deriveCacheControl("/", "text/html; charset=utf-8")).toBe(
      "public, max-age=60, s-maxage=60",
    );
    expect(deriveCacheControl("/about", "text/html")).toBe("public, max-age=60, s-maxage=60");
  });

  test("non-fingerprinted static asset → 1 hour cache", () => {
    expect(deriveCacheControl("/favicon.svg", "image/svg+xml")).toBe(
      "public, max-age=3600, s-maxage=3600",
    );
    expect(deriveCacheControl("/robots.txt", "text/plain")).toBe(
      "public, max-age=3600, s-maxage=3600",
    );
    expect(deriveCacheControl("/images/hero.png", "image/png")).toBe(
      "public, max-age=3600, s-maxage=3600",
    );
  });

  test("fingerprinted path classification beats content-type HTML fallback", () => {
    // If a hashed HTML fragment ever lived under /_astro/, still treat
    // it as immutable — the content hash guarantees freshness.
    expect(deriveCacheControl("/_astro/page.abc.html", "text/html")).toBe(
      "public, max-age=31536000, immutable",
    );
  });

  test("path prefix matching is anchored — /fake/_astro/ does NOT match", () => {
    expect(deriveCacheControl("/fake/_astro/abc.css", "text/css")).toBe(
      "public, max-age=3600, s-maxage=3600",
    );
  });
});

describe("narrowSetCookieDomains (pure helper)", () => {
  test("strips Domain=.creeksandbox.com, keeps cookie + other attrs", () => {
    const headers = new Headers({
      "Set-Cookie": "sid=abc; Domain=.creeksandbox.com; Path=/; HttpOnly",
    });
    narrowSetCookieDomains(headers);
    const cookie = headers.get("Set-Cookie") ?? "";
    expect(cookie).toContain("sid=abc");
    expect(cookie.toLowerCase()).not.toContain("domain=");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Path=/");
  });

  test("host-only cookie (no Domain) passes through unchanged", () => {
    const headers = new Headers({
      "Set-Cookie": "sid=abc; HttpOnly; Secure; SameSite=Lax",
    });
    narrowSetCookieDomains(headers);
    expect(headers.get("Set-Cookie")).toBe("sid=abc; HttpOnly; Secure; SameSite=Lax");
  });

  test("multiple Set-Cookie: narrows the one with Domain, leaves the other", () => {
    const headers = new Headers([
      ["Set-Cookie", "a=1; Domain=.creeksandbox.com; Path=/"],
      ["Set-Cookie", "b=2; HttpOnly"],
    ]);
    narrowSetCookieDomains(headers);
    const cookies = headers.getSetCookie();
    expect(cookies).toContain("a=1; Path=/");
    expect(cookies).toContain("b=2; HttpOnly");
    expect(cookies).toHaveLength(2);
  });
});

describe("extractPreloadLinks", () => {
  test("extracts a single stylesheet link", () => {
    const html = `<html><head><link rel="stylesheet" href="/_astro/a.css"></head></html>`;
    expect(extractPreloadLinks(html)).toEqual(["</_astro/a.css>; rel=preload; as=style"]);
  });

  test("extracts a single module script", () => {
    const html = `<html><head><script type="module" src="/_astro/client.js"></script></head></html>`;
    expect(extractPreloadLinks(html)).toEqual(["</_astro/client.js>; rel=preload; as=script"]);
  });

  test("extracts multiple stylesheets and scripts together", () => {
    const html = `
      <link rel="stylesheet" href="/_astro/a.css" data-precedence="next"/>
      <link rel="stylesheet" href="/_astro/b.css"/>
      <script type="module" src="/_astro/router.js"></script>
    `;
    const hints = extractPreloadLinks(html);
    expect(hints).toContain("</_astro/a.css>; rel=preload; as=style");
    expect(hints).toContain("</_astro/b.css>; rel=preload; as=style");
    expect(hints).toContain("</_astro/router.js>; rel=preload; as=script");
    expect(hints).toHaveLength(3);
  });

  test("accepts single-quoted attribute values", () => {
    const html = `<link rel='stylesheet' href='/a.css'>`;
    expect(extractPreloadLinks(html)).toEqual(["</a.css>; rel=preload; as=style"]);
  });

  test("skips cross-origin URLs", () => {
    const html = `
      <link rel="stylesheet" href="https://cdn.example.com/a.css">
      <link rel="stylesheet" href="//cdn.example.com/b.css">
      <link rel="stylesheet" href="/local.css">
    `;
    expect(extractPreloadLinks(html)).toEqual(["</local.css>; rel=preload; as=style"]);
  });

  test("skips relative paths without leading slash", () => {
    const html = `
      <link rel="stylesheet" href="./a.css">
      <link rel="stylesheet" href="b.css">
      <link rel="stylesheet" href="/c.css">
    `;
    expect(extractPreloadLinks(html)).toEqual(["</c.css>; rel=preload; as=style"]);
  });

  test("skips non-module classic scripts", () => {
    const html = `
      <script src="/classic.js"></script>
      <script type="module" src="/mod.js"></script>
    `;
    expect(extractPreloadLinks(html)).toEqual(["</mod.js>; rel=preload; as=script"]);
  });

  test("skips <link rel='preload'> and other rel values", () => {
    const html = `
      <link rel="preload" href="/font.woff2" as="font">
      <link rel="icon" href="/favicon.svg">
      <link rel="stylesheet" href="/style.css">
    `;
    expect(extractPreloadLinks(html)).toEqual(["</style.css>; rel=preload; as=style"]);
  });

  test("caps the number of hints at 20", () => {
    // Build HTML with 25 stylesheet links
    const links = Array.from(
      { length: 25 },
      (_, i) => `<link rel="stylesheet" href="/a${i}.css">`,
    ).join("\n");
    const hints = extractPreloadLinks(links);
    expect(hints).toHaveLength(20);
  });

  test("returns empty array when HTML has no preloadable assets", () => {
    expect(extractPreloadLinks("<html><body>hi</body></html>")).toEqual([]);
    expect(extractPreloadLinks("")).toEqual([]);
  });

  test("idempotent — multiple calls return identical results", () => {
    const html = `<link rel="stylesheet" href="/a.css">`;
    const first = extractPreloadLinks(html);
    const second = extractPreloadLinks(html);
    expect(first).toEqual(second);
  });
});
