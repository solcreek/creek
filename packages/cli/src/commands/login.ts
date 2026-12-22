import { defineCommand } from "citty";
import consola from "consola";
import { spawn } from "node:child_process";
import { CreekClient } from "@solcreek/sdk";
import {
  DEFAULT_API_URL,
  canStartBrowserLogin,
  exitUnreadableConfig,
  isCurrentApiUrl,
  writeCliConfig,
  readCliConfig,
  getApiUrl,
  getDashboardUrl,
  getTokenInfo,
} from "../utils/config.js";
import { browserSignup } from "../utils/browser-signup.js";
import { startAuthServer } from "../utils/auth-server.js";
import { globalArgs, resolveJsonMode, jsonOutput, isTTY } from "../utils/output.js";
import {
  envOverrideWarning,
  revokeSelf,
  diagnoseTokenFormat,
  isUnsendableTokenFormat,
} from "../utils/api-key.js";

// Some Linux openers stay attached to the browser. Only a failed launch
// competes with the callback. Never wait for a successful opener to exit.
function openBrowser(url: string, onFailure: () => void) {
  const cmd =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "rundll32.exe"
        : "xdg-open";
  try {
    const child = spawn(
      cmd,
      process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url],
      {
        stdio: "ignore",
      },
    );
    child.once("error", onFailure);
    child.once("exit", (code) => {
      if (code !== 0) onFailure();
    });
    child.unref();
  } catch {
    onFailure();
  }
}

export const loginCommand = defineCommand({
  meta: {
    name: "login",
    description: "Authenticate with Creek",
  },
  args: {
    token: {
      type: "string",
      description: "API key (for CI/CD, skips interactive prompt)",
      required: false,
    },
    browser: {
      type: "boolean",
      description:
        "Open the local browser for first-time Creek Cloud signup or login, even without a TTY. Requires user approval.",
      default: false,
    },
    headless: {
      type: "boolean",
      description: "Use headless mode (paste API key manually, for SSH/remote)",
      default: false,
    },
    ...globalArgs,
  },
  async run({ args }) {
    const jsonMode = resolveJsonMode(args);
    if (getTokenInfo().configUnreadable) exitUnreadableConfig(jsonMode);

    if (args.browser) {
      if (args.token !== undefined || args.headless || !browserSignup()) {
        const message =
          "Use --browser alone for first sign-in to Creek Cloud. Check existing credentials and CREEK_TOKEN with creek whoami --json first.";
        if (jsonMode) jsonOutput({ ok: false, error: "browser_login_unavailable", message }, 1);
        consola.error(message);
        process.exit(1);
      }
      return browserLogin(jsonMode, true);
    }

    // Mode 1: --token (CI/CD / agents)
    if (args.token) {
      return await saveAndVerify(args.token, jsonMode);
    }

    // Browser and --headless both block on a human. Non-TTY (agents, CI)
    // would hang on the localhost callback or a prompt — fail immediately.
    if (!isTTY) {
      const login = browserSignup();
      const message =
        "Run `creek login` in your terminal to sign up or sign in. For CI, configure CREEK_TOKEN in the secret store. Never paste a key into chat.";
      if (jsonMode)
        jsonOutput(
          {
            ok: false,
            error: "interactive_login_unsupported",
            message,
            ...(login ? { login } : {}),
          },
          1,
          login ? [login] : undefined,
        );
      consola.error(message);
      process.exit(1);
    }

    // Mode 2: --headless (SSH/remote — prompt for API key)
    if (args.headless) {
      return await headlessLogin();
    }

    // Mode 3: Default — localhost redirect (best UX)
    return await browserLogin(jsonMode);
  },
});

const BROWSER_REQUEST_MS = 15_000;

function cleanupWarning(apiUrl: string) {
  return `Could not confirm cleanup. Review and revoke any unused CLI key at ${getDashboardUrl(apiUrl)}/api-keys before retrying.`;
}

interface BrowserLogin {
  apiUrl: string;
  firstLogin: boolean;
}

async function browserLogin(jsonMode: boolean, explicit = false) {
  // One issuer for the whole flow, even if the config changes while waiting.
  const apiUrl = explicit ? DEFAULT_API_URL : getApiUrl();
  const dashboard = getDashboardUrl(apiUrl);
  let server: Awaited<ReturnType<typeof startAuthServer>> | undefined;
  let key: string;
  const launchError = new Error("Could not open the local browser.");
  try {
    server = await startAuthServer(dashboard);
    const authUrl = `${dashboard}/cli-auth?port=${server.port}&state=${server.state}&expiresAt=${server.expiresAt}`;
    if (!jsonMode) {
      consola.info("Opening browser to authenticate...");
      consola.info(`If the browser doesn't open, visit: ${authUrl}`);
      consola.start("Waiting for authentication...");
    }
    const launchFailed = new Promise<never>((_, reject) => {
      openBrowser(authUrl, () => {
        if (jsonMode) reject(launchError);
        else consola.warn("Open the link above manually or use `creek login --headless`.");
      });
    });
    key = await Promise.race([server.waitForCallback(), launchFailed]);
  } catch (err) {
    server?.close();
    const timeout = err instanceof Error && err.message.startsWith("Login timed out");
    if (jsonMode)
      jsonOutput(
        {
          ok: false,
          error:
            err === launchError
              ? "browser_open_failed"
              : timeout
                ? "login_timeout"
                : "browser_login_failed",
          ...(timeout ? { cleanup: "unconfirmed" } : {}),
          message: timeout
            ? `Login timed out. ${cleanupWarning(apiUrl)}`
            : "Browser login failed. Run `creek login` in a local terminal.",
        },
        1,
      );
    consola.error(err instanceof Error ? err.message : "Browser login failed.");
    if (timeout) consola.warn(cleanupWarning(apiUrl));
    consola.info("For a terminal without a browser, use `creek login --headless`.");
    process.exit(1);
  }
  return saveAndVerify(key, jsonMode, { apiUrl, firstLogin: explicit });
}

/** The callback key is newly issued. Never revoke an existing user-supplied key. */
async function discardBrowserKey(
  browser: BrowserLogin,
  client: CreekClient | undefined,
  jsonMode: boolean,
  error: string,
  reason: string,
): Promise<never> {
  const result = client && (await revokeSelf(client, AbortSignal.timeout(BROWSER_REQUEST_MS)));
  const cleanup = result?.ok ? (result.revoked ? "revoked" : "already_invalid") : "unconfirmed";
  const message =
    reason +
    (cleanup === "unconfirmed"
      ? " " + cleanupWarning(browser.apiUrl)
      : " The unused CLI key is no longer active.");
  if (jsonMode) jsonOutput({ ok: false, error, message, cleanup }, 1);
  consola.error(message);
  process.exit(1);
}

/**
 * Headless login: prompt user to paste API key from dashboard.
 */
async function headlessLogin() {
  const dashboardUrl = getDashboardUrl();

  consola.info("Create an API key in the Creek dashboard:");
  consola.info(`  ${dashboardUrl}/api-keys`);
  consola.info("");

  const apiKey = await consola.prompt("Paste your API key:", { type: "text" });

  if (!apiKey || typeof apiKey !== "string") {
    consola.error("No API key provided");
    process.exit(1);
  }

  await saveAndVerify(apiKey.trim());
}

/**
 * Validate key against API, save to config, print success.
 */
async function saveAndVerify(apiKey: string, jsonMode = false, browser?: BrowserLogin) {
  const formatIssue = diagnoseTokenFormat(apiKey);
  if (isUnsendableTokenFormat(formatIssue)) {
    if (browser)
      return discardBrowserKey(
        browser,
        undefined,
        jsonMode,
        "invalid_token",
        "Invalid callback key.",
      );
    const message = `Invalid API key. ${formatIssue.message}`;
    if (jsonMode)
      jsonOutput(
        { ok: false, error: "invalid_token", message, tokenFormatIssue: formatIssue.code },
        1,
        [
          {
            command: "creek login --token <KEY> --json",
            description: "Retry with a valid API key",
          },
        ],
      );
    consola.error(message);
    process.exit(1);
  }
  if (!jsonMode) consola.start("Verifying...");
  const apiUrl = browser?.apiUrl ?? getApiUrl();
  const client = new CreekClient(apiUrl, apiKey);
  const canSave = (config?: ReturnType<typeof readCliConfig>) =>
    !browser ||
    (browser.firstLogin ? canStartBrowserLogin(config) : isCurrentApiUrl(apiUrl, config));
  const changed = "Credentials or API changed during login. Check creek whoami --json.";
  if (browser && !canSave())
    return discardBrowserKey(browser, client, jsonMode, "browser_login_unavailable", changed);

  let session;
  try {
    session = await client.getSession(
      browser ? AbortSignal.timeout(BROWSER_REQUEST_MS) : undefined,
    );
  } catch (err) {
    if (!browser) throw err;
    return discardBrowserKey(
      browser,
      client,
      jsonMode,
      "browser_login_failed",
      "Could not verify the CLI key.",
    );
  }
  if (!session?.user) {
    if (browser)
      return discardBrowserKey(
        browser,
        client,
        jsonMode,
        "invalid_token",
        "The API refused the CLI key.",
      );
    const message = formatIssue ? `Invalid API key. ${formatIssue.message}` : "Invalid API key";
    if (jsonMode)
      jsonOutput(
        {
          ok: false,
          error: "invalid_token",
          message,
          ...(formatIssue ? { tokenFormatIssue: formatIssue.code } : {}),
        },
        1,
        [
          {
            command: "creek login --token <KEY> --json",
            description: "Retry with a valid API key",
          },
        ],
      );
    consola.error(
      formatIssue
        ? `Invalid API key. ${formatIssue.message}`
        : "Invalid API key. Please check and try again.",
    );
    process.exit(1);
  }

  let saved;
  try {
    saved = writeCliConfig(() => {
      const config = readCliConfig();
      if (!canSave(config)) return;
      return { ...config, token: apiKey, tokenApiUrl: apiUrl };
    });
  } catch (err) {
    if (!browser) throw err;
    return discardBrowserKey(
      browser,
      client,
      jsonMode,
      "browser_login_failed",
      "Could not save the CLI key. Check the local config and any running login.",
    );
  }
  if (browser && !saved)
    return discardBrowserKey(browser, client, jsonMode, "browser_login_unavailable", changed);

  // CREEK_TOKEN wins over the key just saved; say so instead of letting
  // every later command silently use another key.
  const info = getTokenInfo();
  const warning = envOverrideWarning(info);

  if (jsonMode) {
    jsonOutput(
      {
        ok: true,
        user: session.user.name,
        email: session.user.email,
        saved: true,
        tokenSource: info.source,
        ...(warning ? { warning } : {}),
      },
      0,
      [
        ...(warning
          ? [{ command: "unset CREEK_TOKEN", description: "Use the key this login saved" }]
          : []),
        { command: "creek whoami --json", description: "Show the user and the API key in use" },
      ],
    );
  }

  consola.success(`Logged in as ${session.user.name} (${session.user.email})`);
  if (warning) {
    consola.warn(
      "CREEK_TOKEN is set in this environment and will keep winning: every command uses it, not the key saved now. Unset CREEK_TOKEN to use the saved key.",
    );
  }
}
