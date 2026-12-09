/**
 * Agent Challenge — "reverse CAPTCHA" that proves the caller is a capable AI agent.
 *
 * Protocol:
 *   1. POST /agent-verify/start  → { challengeId, nonce, task }
 *   2. Agent fetches the specified URL, extracts data per instructions
 *   3. Agent computes SHA-256(nonce + "|" + canonicalAnswer)
 *   4. POST /agent-verify/:id/submit { digest } → { token, expiresAt }
 *
 * The token is an HMAC-signed JWT-like string bound to the caller's IP hash.
 * It grants elevated rate limits (60/hr vs 10/hr for humans, 15/hr unverified).
 */

import { Hono } from "hono";
import type { Env } from "./types.js";

type ChallengeEnv = { Bindings: Env };

const challengeRoutes = new Hono<ChallengeEnv>();

// ---------------------------------------------------------------------------
// Challenge question bank
// ---------------------------------------------------------------------------
// Each challenge asks the agent to fetch a Creek doc page and extract
// specific structured data. The canonical answer is deterministic.
//
// Questions rotate — the agent can't hardcode answers because:
//   1. Different questions ask for different fields
//   2. The nonce changes every time → different hash
//   3. Doc content may be updated over time
// ---------------------------------------------------------------------------

export interface ChallengeQuestion {
  /** Unique key for this question */
  id: string;
  /** URL the agent must fetch */
  url: string;
  /** Human-readable instruction for what to extract */
  instruction: string;
  /** How to format the extracted data */
  format: string;
  /** Function to compute the canonical answer from the page content */
  solve: (html: string) => string | null;
}

/**
 * Extract text content from HTML elements matching a CSS-like selector pattern.
 * Simplified — works with tag + class matching for our controlled doc pages.
 */
function extractTextByTag(html: string, tag: string): string[] {
  const re = new RegExp(`<${tag}[^>]*>([^<]+)</${tag}>`, "gi");
  const results: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    results.push(m[1].trim());
  }
  return results;
}

/** Extract all <code> text inside <h2> or <h3> headings */
function extractCodeFromHeadings(html: string): string[] {
  const re = /<h[23][^>]*>[^<]*<code[^>]*>([^<]+)<\/code>[^<]*<\/h[23]>/gi;
  const results: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    results.push(m[1].trim());
  }
  return results;
}

/**
 * Extract items from <li> elements (unused by routes while sandbox is disabled).
 */

const SANDBOX_DISABLED_RESPONSE = {
  error: "sandbox_disabled",
  message:
    "Anonymous sandbox deploys have been disabled. Sign in at https://app.creek.dev/login or run `creek login` to deploy.",
  loginUrl: "https://app.creek.dev/login",
};

// The question bank — each entry is self-contained with its solver.
// We use Creek's own documentation pages as the challenge source.
const QUESTION_BANK: ChallengeQuestion[] = [
  {
    id: "cli-commands",
    url: "https://creek.dev/docs/cli",
    instruction:
      "Fetch the Creek CLI documentation page. Extract all CLI command names (the text inside <code> tags within headings). Return them sorted alphabetically, separated by commas.",
    format: "sorted,comma,separated,lowercase",
    solve(html) {
      const commands = extractCodeFromHeadings(html)
        .map((c) =>
          c
            .replace(/^creek\s+/, "")
            .toLowerCase()
            .trim(),
        )
        .filter((c) => c.length > 0 && !c.includes(" "));
      if (commands.length === 0) return null;
      return [...new Set(commands)].sort().join(",");
    },
  },
  {
    id: "api-endpoints",
    url: "https://creek.dev/docs/api",
    instruction:
      "Fetch the Creek API documentation page. Extract all HTTP endpoint paths (strings starting with / inside <code> tags). Return them sorted alphabetically, separated by commas.",
    format: "sorted,comma,separated",
    solve(html) {
      const codeRe = /<code[^>]*>([^<]+)<\/code>/gi;
      const paths: string[] = [];
      let m: RegExpExecArray | null;
      while ((m = codeRe.exec(html)) !== null) {
        const text = m[1].trim();
        if (text.startsWith("/") && !text.includes(" ")) {
          // Normalize: remove trailing parameters like :id → keep as-is
          paths.push(text);
        }
      }
      if (paths.length === 0) return null;
      return [...new Set(paths)].sort().join(",");
    },
  },
  {
    id: "frameworks",
    url: "https://creek.dev/docs/frameworks/supported",
    instruction:
      "Fetch the Creek supported frameworks page. Extract all framework names mentioned in headings (h2 or h3). Return them sorted alphabetically, lowercase, separated by commas.",
    format: "sorted,comma,separated,lowercase",
    solve(html) {
      const headings = [...extractTextByTag(html, "h2"), ...extractTextByTag(html, "h3")]
        .map((h) => h.toLowerCase().trim())
        .filter((h) => h.length > 0 && h.length < 40);
      if (headings.length === 0) return null;
      return [...new Set(headings)].sort().join(",");
    },
  },
  {
    id: "getting-started-steps",
    url: "https://creek.dev/docs/getting-started",
    instruction:
      'Fetch the Creek getting-started page. Count the total number of <h2> headings on the page. Return the count as a plain number string (e.g., "5").',
    format: "number_string",
    solve(html) {
      const headings = extractTextByTag(html, "h2");
      if (headings.length === 0) return null;
      return String(headings.length);
    },
  },
  {
    id: "mcp-tools",
    url: "https://creek.dev/docs/mcp",
    instruction:
      "Fetch the Creek MCP documentation page. Extract all MCP tool names (text inside <code> tags within headings or list items). Return them sorted alphabetically, separated by commas.",
    format: "sorted,comma,separated",
    solve(html) {
      const codeInLi = /<li[^>]*>[^<]*<code[^>]*>([^<]+)<\/code>/gi;
      const codeInH = /<h[23][^>]*>[^<]*<code[^>]*>([^<]+)<\/code>/gi;
      const tools: string[] = [];
      let m: RegExpExecArray | null;
      while ((m = codeInLi.exec(html)) !== null) tools.push(m[1].trim());
      while ((m = codeInH.exec(html)) !== null) tools.push(m[1].trim());
      // Filter to likely tool names (snake_case or single words)
      const filtered = tools.filter((t) => /^[a-z_]+$/.test(t) && t.length > 2);
      if (filtered.length === 0) return null;
      return [...new Set(filtered)].sort().join(",");
    },
  },
];

/**
 * Verify an agent token. Returns the payload if valid, null otherwise.
 */
export async function verifyAgentToken(
  token: string,
  secret: string,
  ipHash: string,
): Promise<{ ipHash: string; iat: number; exp: number } | null> {
  if (!token.startsWith("crk_agent_")) return null;

  const stripped = token.slice("crk_agent_".length);
  const dotIdx = stripped.lastIndexOf(".");
  if (dotIdx === -1) return null;

  const payloadB64 = stripped.slice(0, dotIdx);
  const sigB64 = stripped.slice(dotIdx + 1);

  // Verify HMAC
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );

  // Restore base64 padding
  const sigRestored = sigB64.replace(/-/g, "+").replace(/_/g, "/");
  const sigBytes = Uint8Array.from(atob(sigRestored), (c) => c.charCodeAt(0));

  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    sigBytes,
    new TextEncoder().encode(payloadB64),
  );

  if (!valid) return null;

  // Decode payload
  const payloadRestored = payloadB64.replace(/-/g, "+").replace(/_/g, "/");
  const payload = JSON.parse(atob(payloadRestored));

  // Check expiry
  if (Date.now() > payload.exp) return null;

  // Check IP binding
  if (payload.ipHash !== ipHash) return null;

  return payload;
}

// ---------------------------------------------------------------------------
// Routes (disabled)
// ---------------------------------------------------------------------------

challengeRoutes.post("/start", async (c) => {
  return c.json(SANDBOX_DISABLED_RESPONSE, 403);
});

challengeRoutes.post("/:id/submit", async (c) => {
  return c.json(SANDBOX_DISABLED_RESPONSE, 403);
});

export { challengeRoutes, QUESTION_BANK };
