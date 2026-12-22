/**
 * The API key the CLI is using: where it came from, and what the API says
 * about it (GET /api-keys/self). Shared by whoami, login, logout and keys.
 *
 * The CLI authenticates every request with an API key (x-api-key), never
 * with a dashboard session. Key management routes that need a session
 * (minting, listing, revoking other keys) are therefore out of its reach;
 * a key can only read and revoke itself.
 */

import {
  CreekApiError,
  CreekAuthError,
  isApiKeySelfUnsupported,
  type ApiKeySelf,
  type CreekClient,
} from "@solcreek/sdk";
import type { TokenInfo } from "./config.js";

/** What `--json` output reports about a key. */
export interface KeySummary {
  id: string;
  name: string | null;
  /** The first characters of the key, to tell keys apart. */
  start: string | null;
  kind: "legacy" | "scoped";
  /** The pinned team; null for a legacy key (it acts in any of its owner's teams). */
  team: { id: string; slug: string | null } | null;
  /** Stored scopes; null for a legacy key (full access). */
  scopes: string[] | null;
  /** Scopes the owner's current team role still lets the key use; null for a legacy key. */
  effectiveScopes: string[] | null;
  role: string | null;
  access: "scoped" | "full" | "none";
  expiresAt: string | null;
  expired: boolean;
  createdAt: string | null;
  lastUsedAt: string | null;
  warning?: string;
}

/**
 * Non-secret key prefixes. Creek keys are minted with "crk_sk_live_"
 * (control-plane tenant/auth.ts, defaultPrefix), and Better Auth stores the
 * first 16 characters as `start`: that prefix plus 4 secret characters.
 */
export const KEY_PREFIXES = ["crk_sk_live_", "crk_sk_test_", "ck_"] as const;
/** Secret characters a key hint may show: as many as Better Auth's `start`. */
export const KEY_HINT_SECRET_CHARS = 4;

/**
 * The most of a key the CLI ever prints: its non-secret prefix plus at most
 * KEY_HINT_SECRET_CHARS characters (only those characters, for a key without
 * a known prefix). Also applied to the API's `start`, so a longer stored
 * start never widens it.
 */
export function keyHint(key: string): string {
  const prefix = KEY_PREFIXES.find((p) => key.startsWith(p)) ?? "";
  return key.slice(0, prefix.length + KEY_HINT_SECRET_CHARS);
}

export function keySummary(self: ApiKeySelf): KeySummary {
  return {
    id: self.id,
    name: self.name,
    start: self.start ? keyHint(self.start) : null,
    kind: self.legacy ? "legacy" : "scoped",
    team: self.team,
    scopes: self.scopes,
    effectiveScopes: self.effectiveScopes,
    role: self.role,
    access: self.access,
    expiresAt: self.expiresAt,
    expired: self.expired,
    createdAt: self.createdAt,
    lastUsedAt: self.lastUsedAt,
    ...(self.warning ? { warning: self.warning } : {}),
  };
}

export type KeyLookup =
  | { ok: true; key: KeySummary }
  | {
      ok: false;
      /** server_unsupported: the API predates /api-keys/self. */
      error: "server_unsupported" | "unauthorized" | "lookup_failed";
      message: string;
      status?: number;
      cause?: unknown;
    };

export const SERVER_UNSUPPORTED_MESSAGE =
  "This Creek API does not support reading API key details (GET /api-keys/self). Upgrade the control-plane, or check the key in the dashboard.";

/** GET /api-keys/self, never throwing: a failure says why. */
export async function lookupKey(client: CreekClient): Promise<KeyLookup> {
  try {
    return { ok: true, key: keySummary(await client.getApiKeySelf()) };
  } catch (err) {
    if (isApiKeySelfUnsupported(err)) {
      return { ok: false, error: "server_unsupported", message: SERVER_UNSUPPORTED_MESSAGE };
    }
    if (err instanceof CreekAuthError) {
      return { ok: false, error: "unauthorized", message: err.message, status: 401, cause: err };
    }
    const status = (err as { status?: unknown }).status;
    return {
      ok: false,
      error: "lookup_failed",
      message: err instanceof Error ? err.message : String(err),
      ...(typeof status === "number" ? { status } : {}),
      cause: err,
    };
  }
}

export type RevokeResult =
  | { ok: true; revoked: true; keyId: string }
  /** The API already refuses the key: nothing left to revoke. */
  | { ok: true; revoked: false; reason: "already_invalid"; message: string }
  /**
   * Anything but a 2xx or a 401: the outcome is unknown. The DELETE may
   * have revoked the key before the connection dropped or the response
   * failed, so the caller keeps the key and asks for a re-run (which
   * answers 401, already_invalid, if it did).
   */
  | {
      ok: false;
      error: "server_unsupported" | "revoke_failed";
      message: string;
      status?: number;
      mayHaveApplied: true;
    };

/**
 * DELETE /api-keys/self, never throwing. Only two answers are known
 * outcomes: a 2xx (revoked now) and a 401 (already revoked, expired or
 * unknown — the state revoking asks for — so a success with revoked:
 * false). Everything else is unknown (mayHaveApplied).
 */
export async function revokeSelf(client: CreekClient, signal?: AbortSignal): Promise<RevokeResult> {
  try {
    const res = await client.revokeApiKeySelf(signal);
    return { ok: true, revoked: true, keyId: res.id };
  } catch (err) {
    if (err instanceof CreekAuthError) {
      return {
        ok: true,
        revoked: false,
        reason: "already_invalid",
        message: "The API no longer accepts this key (already revoked, expired or invalid).",
      };
    }
    if (isApiKeySelfUnsupported(err)) {
      return {
        ok: false,
        error: "server_unsupported",
        message:
          "This Creek API did not accept DELETE /api-keys/self (it may predate key management); the revocation is not confirmed.",
        ...(err instanceof CreekApiError ? { status: err.status } : {}),
        mayHaveApplied: true,
      };
    }
    const status = (err as { status?: unknown }).status;
    return {
      ok: false,
      error: "revoke_failed",
      message: `The revocation could not be confirmed (${err instanceof Error ? err.message : String(err)}); the key may or may not have been revoked.`,
      ...(typeof status === "number" ? { status } : {}),
      mayHaveApplied: true,
    };
  }
}

/**
 * The warning for a stored key that CREEK_TOKEN overrides, or null. The
 * variable wins whenever it is set, even empty (then no key is sent at all).
 */
export function envOverrideWarning(info: TokenInfo): string | null {
  if (info.source !== "env:CREEK_TOKEN") return null;
  if (!info.token) {
    return "CREEK_TOKEN is set but empty: the CLI sends no API key and ignores the key saved by `creek login`. Unset CREEK_TOKEN to use the saved key.";
  }
  if (info.shadowsConfigToken) {
    return "CREEK_TOKEN is set: it overrides the key saved by `creek login` for every command. Unset CREEK_TOKEN to use the saved key.";
  }
  return null;
}

/** Human lines describing a key. */
export function keyLines(key: KeySummary): string[] {
  const lines = [
    `  Key:    ${key.name ?? "(unnamed)"} (${key.id}${key.start ? `, ${key.start}…` : ""})`,
  ];
  if (key.kind === "legacy") {
    lines.push("  Kind:   legacy (full access in every team you belong to)");
  } else {
    lines.push(`  Kind:   scoped to team ${key.team?.slug ?? key.team?.id ?? "?"}`);
    lines.push(
      `  Scopes: ${key.effectiveScopes?.length ? key.effectiveScopes.join(", ") : "none"}`,
    );
    const lost = (key.scopes ?? []).filter((s) => !key.effectiveScopes?.includes(s));
    if (lost.length > 0) lines.push(`          (not allowed by your role now: ${lost.join(", ")})`);
  }
  lines.push(
    `  Expiry: ${key.expiresAt ?? "never"}${key.expired ? " (expired)" : ""}`,
    `  Used:   ${key.lastUsedAt ?? "never"}`,
  );
  return lines;
}

export function describeTokenSource(info: Pick<TokenInfo, "source">): string {
  return info.source === "env:CREEK_TOKEN"
    ? "CREEK_TOKEN environment variable"
    : "~/.creek/config.json (creek login)";
}

export type TokenFormatIssueCode =
  | "contains_newline"
  | "contains_nul"
  | "invalid_header_chars"
  | "wrapped_in_quotes"
  | "surrounding_whitespace"
  | "looks_like_json"
  | "contains_whitespace";

export interface TokenFormatIssue {
  code: TokenFormatIssueCode;
  message: string;
}

function hasInvalidHeaderChar(token: string): boolean {
  for (let i = 0; i < token.length; i++) {
    const code = token.charCodeAt(i);
    // Reject ASCII control chars (except HTAB) and non-ByteString chars (> 0xff)
    // because undici/fetch throws with the header value in the error message.
    if ((code <= 0x1f && code !== 0x09) || code === 0x7f || code > 0xff) {
      return true;
    }
  }
  return false;
}

export type UnsendableTokenFormatCode =
  | "contains_newline"
  | "contains_nul"
  | "invalid_header_chars";

/** True when sending the token in an HTTP header would crash fetch (possibly echoing it). */
export function isUnsendableTokenFormat(
  issue: TokenFormatIssue | null,
): issue is TokenFormatIssue & { code: UnsendableTokenFormatCode } {
  return (
    issue?.code === "contains_newline" ||
    issue?.code === "contains_nul" ||
    issue?.code === "invalid_header_chars"
  );
}

/**
 * Inspect an API key for common copy/paste or secret-quoting mistakes without
 * ever echoing or logging the raw token value. Returns null when no formatting
 * issue is apparent.
 */
export function diagnoseTokenFormat(token: string): TokenFormatIssue | null {
  if (/[\r\n]/.test(token)) {
    return {
      code: "contains_newline",
      message:
        "The API key contains a newline or carriage return; write the raw key without a trailing newline (for example with `printf '%s'`).",
    };
  }
  if (token.includes("\0")) {
    return {
      code: "contains_nul",
      message:
        "The API key contains a NUL character; re-save or re-export the raw key without binary/NUL bytes.",
    };
  }
  if (hasInvalidHeaderChar(token)) {
    return {
      code: "invalid_header_chars",
      message:
        "The API key contains control or non-ASCII characters that cannot be sent in an HTTP header; re-copy the raw key.",
    };
  }
  if (
    token.length >= 2 &&
    ((token.startsWith('"') && token.endsWith('"')) ||
      (token.startsWith("'") && token.endsWith("'")))
  ) {
    return {
      code: "wrapped_in_quotes",
      message:
        "The API key appears to be wrapped in quotes; remove surrounding single or double quotes so only the raw key is sent.",
    };
  }
  if (token !== token.trim()) {
    return {
      code: "surrounding_whitespace",
      message:
        "The API key has leading or trailing whitespace; remove extra spaces around the key.",
    };
  }
  if (token.trimStart().startsWith("{")) {
    return {
      code: "looks_like_json",
      message:
        "The API key looks like a JSON object; pass only the raw key string (for example `crk_sk_live_...`).",
    };
  }
  if (/\s/.test(token)) {
    return {
      code: "contains_whitespace",
      message: "The API key contains whitespace; remove spaces inside the value.",
    };
  }
  return null;
}
