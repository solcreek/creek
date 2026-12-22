import {
  readFileSync,
  writeFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmdirSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import consola from "consola";
import { isTTY, jsonOutput } from "./output.js";

interface CliConfig {
  token?: string;
  /**
   * The API `creek login` verified the saved token against: the token is
   * bound to it and never sent to another API. Absent in configs written
   * by older CLIs: such a token is unbound (its API is unknown) and is
   * sent to the API in use, as before.
   */
  tokenApiUrl?: string;
  apiUrl?: string;
}

export const DEFAULT_API_URL = "https://api.creek.dev";

/**
 * An API URL as compared for key binding: its origin (scheme, lower-cased
 * host, port with the scheme's default dropped) plus its path without
 * trailing slashes. A string that is not a URL is compared as written.
 */
function normalizeApiUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.origin + u.pathname.replace(/\/+$/, "");
  } catch {
    return url.replace(/\/+$/, "");
  }
}

/** Whether two API URLs name the same API. */
export function sameApiUrl(a: string, b: string): boolean {
  return normalizeApiUrl(a) === normalizeApiUrl(b);
}

// Resolved on each call (not at import), so HOME decides where the config
// lives for the whole run, tests included.
function configDir(): string {
  return join(homedir(), ".creek");
}

function configFile(): string {
  return join(configDir(), "config.json");
}

export function getConfigDir(): string {
  return configDir();
}

const CONFIG_ERROR =
  "Cannot read ~/.creek/config.json. Check that it is a regular file (no symlinks) with readable permissions and valid JSON. Keep its contents private.";

// Return false only for a missing file. Atomic rename would replace a
// symlink itself and leave the managed key behind.
// Apply the same policy when loading and just before committing a write.
function checkConfigFile(file: string): boolean {
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return false;
  if (!entry.isFile()) throw new Error(CONFIG_ERROR);
  return true;
}

// Only a missing file means an empty config. Never expose parser diagnostics
// to an agent: they may include the stored credential.
function loadCliConfig(): CliConfig | null {
  const file = configFile();
  try {
    if (!checkConfigFile(file)) return {};
    const value = JSON.parse(readFileSync(file, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    for (const field of ["token", "tokenApiUrl", "apiUrl"]) {
      if (field in value && typeof value[field] !== "string") return null;
    }
    return value;
  } catch {
    return null;
  }
}

export function exitUnreadableConfig(jsonMode: boolean): never {
  if (jsonMode)
    jsonOutput(
      { ok: false, authenticated: false, error: "cli_config_unreadable", message: CONFIG_ERROR },
      1,
    );
  consola.error(CONFIG_ERROR);
  process.exit(1);
}

// Commands that need the config must stop before choosing a destination
// or suggesting a login. Writers throw instead so they can release the lock.
function configForCommand(): CliConfig {
  const config = loadCliConfig();
  if (config === null) exitUnreadableConfig(process.argv.includes("--json") || !isTTY);
  return config;
}

/** Writers must preserve an existing config they cannot read. */
export function readCliConfig(): CliConfig {
  const config = loadCliConfig();
  if (!config) throw new Error(CONFIG_ERROR);
  return config;
}

// Each contender publishes a non-empty directory in one rename. Its single
// file identifies the writer and later holds the staged config. Never remove
// a shared lock path recursively: a different writer may already own it.
function releaseWriter(dir: string, owner: string) {
  try {
    unlinkSync(join(dir, owner));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  try {
    rmdirSync(dir);
  } catch (err) {
    // Another contender may have replaced the now empty directory.
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((err as NodeJS.ErrnoException).code ?? ""))
      throw err;
  }
}

function recoverWriter(lock: string): boolean {
  let entries;
  try {
    entries = readdirSync(lock);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
  if (!entries.length) {
    // Crashed after committing the rename but before removing the directory.
    try {
      rmdirSync(lock);
    } catch {
      /* A competing writer may have acquired it. */
    }
    return true;
  }
  const [owner] = entries;
  const match = /^writer-(\d+)-[a-zA-Z0-9_-]+$/.exec(owner);
  if (entries.length !== 1 || !match) return false;
  try {
    process.kill(Number(match[1]), 0);
    return false;
  } catch (err) {
    // EPERM, a reused PID or an unknown state cannot establish abandonment.
    if ((err as NodeJS.ErrnoException).code !== "ESRCH") return false;
    releaseWriter(lock, owner);
    return true;
  }
}

/** Recheck login/logout preconditions inside the lock and commit atomically. */
export function writeCliConfig(update: CliConfig | (() => CliConfig | undefined)): boolean {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const lock = join(configDir(), "config-writer");
  const pending = mkdtempSync(join(configDir(), `writer-${process.pid}-`));
  const owner = basename(pending);
  let dir = pending;
  let committed = false;
  try {
    writeFileSync(join(pending, owner), "", { flag: "wx", mode: 0o600 });
    try {
      renameSync(pending, lock);
    } catch (err) {
      if (!["ENOTEMPTY", "EEXIST", "EPERM"].includes((err as NodeJS.ErrnoException).code ?? ""))
        throw err;
      if (!recoverWriter(lock))
        throw new Error("EEXIST: Creek config is locked by another writer", { cause: err });
      renameSync(pending, lock);
    }
    dir = lock;
    const config = typeof update === "function" ? update() : update;
    if (!config) return false;
    const staged = join(lock, owner);
    writeFileSync(staged, JSON.stringify(config, null, 2), { flag: "r+" });
    const file = configFile();
    checkConfigFile(file);
    renameSync(staged, file);
    committed = true;
    return true;
  } finally {
    try {
      releaseWriter(dir, owner);
    } catch (err) {
      // A successful rename leaves an empty lock the next writer can reclaim.
      // Reporting a failed save here would revoke the key now on disk.
      if (!committed) throw err;
    }
  }
}

/**
 * Remove the stored API key (and the API it was saved for), keeping the
 * rest of the config (apiUrl). With `expected`, only when the config still
 * holds exactly that key: a `creek login` that ran meanwhile is kept.
 * Returns whether a key was removed.
 */
export function clearCliToken(expected?: string): boolean {
  return writeCliConfig(() => {
    const config = readCliConfig();
    if (config.token === undefined || (expected !== undefined && config.token !== expected)) return;
    const { token: _token, tokenApiUrl: _url, ...rest } = config;
    return rest;
  });
}

/** Where the API key in use comes from. */
export type TokenSource = "env:CREEK_TOKEN" | "config";

export interface TokenInfo {
  /** Do not offer sign-in or overwrite a config that could not be read. */
  configUnreadable?: boolean;
  /** The key every command sends; "" or undefined means not authenticated. */
  token: string | undefined;
  source: TokenSource | null;
  /**
   * CREEK_TOKEN is set (even empty) and a different key is stored by
   * `creek login`: the stored key is ignored while the variable is set.
   */
  shadowsConfigToken: boolean;
  /** The key saved by `creek login`, if any (whether or not it is in use). */
  savedToken: string | undefined;
  /** The API the saved key is bound to; undefined when unbound or none. */
  savedApiUrl: string | undefined;
  /**
   * A saved key from an older CLI, with no recorded API: it is sent to the
   * API in use, as before. `creek login` again binds it.
   */
  savedKeyUnbound: boolean;
  /**
   * The saved key is bound to another API than the one the CLI would talk
   * to now: it must not be sent (or revoked, or cleared) here.
   */
  savedKeyApiMismatch: boolean;
}

/**
 * The key in use and where it came from. Same precedence as getToken():
 * CREEK_TOKEN, when set at all (even empty), wins over the stored key.
 */
export function getTokenInfo(config = loadCliConfig()): TokenInfo {
  const stored = config?.token || undefined;
  const savedApiUrl = stored ? config?.tokenApiUrl : undefined;
  const saved = {
    ...(config === null ? { configUnreadable: true } : {}),
    savedToken: stored,
    savedApiUrl,
    savedKeyUnbound: Boolean(stored) && !config?.tokenApiUrl,
    savedKeyApiMismatch: savedApiUrl !== undefined && !isCurrentApiUrl(savedApiUrl, config),
  };
  const env = process.env.CREEK_TOKEN;
  if (env !== undefined) {
    return {
      token: env,
      source: "env:CREEK_TOKEN",
      shadowsConfigToken: Boolean(stored) && stored !== env,
      ...saved,
    };
  }
  return { token: stored, source: stored ? "config" : null, shadowsConfigToken: false, ...saved };
}

/**
 * Where the active token comes from, without returning any token string.
 * Commands that already obtained the token via {@link getToken} can use this
 * for error diagnostics without bypassing getToken()'s API-binding guard.
 */
export function getTokenSource(): {
  source: TokenSource | null;
  shadowsConfigToken: boolean;
} {
  const { source, shadowsConfigToken } = getTokenInfo();
  return { source, shadowsConfigToken };
}

/** Check the credential and API against the same snapshot, including under the writer lock. */
export function canStartBrowserLogin(config = loadCliConfig()): boolean {
  return (
    config !== null &&
    getTokenInfo(config).source === null &&
    isCurrentApiUrl(DEFAULT_API_URL, config)
  );
}

/**
 * The key every command sends — the one place a command gets it.
 * CREEK_TOKEN, when set (even empty), wins. A key saved by `creek login`
 * is bound to the API it was verified against (tokenApiUrl): when the CLI
 * would talk to another API, this exits 1 with api_mismatch before any
 * request, so the key never reaches that API. A key saved by an older CLI
 * (no tokenApiUrl) is unbound and sent as before.
 */
export function getToken(): string | undefined {
  const env = process.env.CREEK_TOKEN;
  if (env !== undefined) return env;
  const info = getTokenInfo(configForCommand());
  if (info.savedKeyApiMismatch) {
    // No args here: JSON when asked for, or when stdout is not a terminal
    // (resolveJsonMode's rule).
    exitApiMismatch(process.argv.includes("--json") || !isTTY, info, "send it");
  }
  return info.token;
}

/**
 * Refuse to use a bound saved key against an API other than the one
 * `creek login` bound it to. Exits 1 with api_mismatch, naming both URLs;
 * nothing is sent. getToken() calls it for every command; whoami, keys and
 * logout call it before they use, revoke or clear the saved key.
 */
export function exitApiMismatch(
  jsonMode: boolean,
  info: TokenInfo,
  action: string,
  extra: Record<string, unknown> = {},
): never {
  const apiUrl = getApiUrl();
  const message = `The saved API key belongs to ${info.savedApiUrl}, but the CLI would talk to ${apiUrl} (CREEK_API_URL or the config's apiUrl). Refusing to ${action}: the key is never sent to another API. Point the CLI at ${info.savedApiUrl}, or log in to ${apiUrl} with \`creek login --token <KEY>\`.`;
  if (jsonMode)
    jsonOutput(
      {
        ok: false,
        error: "api_mismatch",
        message,
        savedKeyApiUrl: info.savedApiUrl,
        apiUrl,
        tokenSource: info.source,
        ...extra,
      },
      1,
      [
        {
          command: `CREEK_API_URL=${info.savedApiUrl} creek whoami --json`,
          description: "Use the saved key with the API it belongs to",
        },
        { command: "creek login --token <KEY> --json", description: `Log in to ${apiUrl}` },
      ],
    );
  consola.error(message);
  process.exit(1);
}

/**
 * Whether a key is present, without sending or checking it: for decisions
 * taken before any request (where a deploy goes, a dry-run plan). Same
 * precedence as getToken(). A saved key bound to another API counts as
 * signed in: getToken() refuses it (api_mismatch) on the path that would
 * actually send it, so `deploy --prod` still refuses while `--sandbox` and
 * `--dry-run`, which never send it, go ahead.
 */
export function isSignedIn(): boolean {
  const env = process.env.CREEK_TOKEN;
  if (env && process.env.CREEK_API_URL?.trim()) return true;
  const config = configForCommand();
  return Boolean(env ?? config.token);
}

function apiUrlFor(config: CliConfig): string {
  return process.env.CREEK_API_URL ?? config.apiUrl ?? DEFAULT_API_URL;
}

// A browser login must still be able to discard a newly issued key if the
// config becomes unreadable while the user is away from the terminal.
export function isCurrentApiUrl(apiUrl: string, config = loadCliConfig()): boolean {
  return config !== null && sameApiUrl(apiUrlFor(config), apiUrl);
}

export function getApiUrl(): string {
  // An unreadable config may select another server. Never guess the
  // destination for CREEK_TOKEN when that selection is unknown.
  const override = process.env.CREEK_API_URL;
  if (override?.trim()) return override;
  return apiUrlFor(configForCommand());
}

/**
 * The dashboard for the API in use:
 *   https://api.creek.dev → https://app.creek.dev
 *   http://localhost:8787 → http://localhost:3000
 */
export function getDashboardUrl(apiUrl = getApiUrl()): string {
  return apiUrl.replace("api.", "app.").replace(":8787", ":3000").replace(/\/+$/, "");
}

export function getSandboxApiUrl(): string {
  return process.env.CREEK_SANDBOX_API_URL ?? "https://sandbox-api.creek.dev";
}
