import { defineCommand } from "citty";
import consola from "consola";
import { execFileSync } from "node:child_process";
import { CreekClient } from "@solcreek/sdk";
import {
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
  diagnoseTokenFormat,
  isUnsendableTokenFormat,
} from "../utils/api-key.js";

function openBrowser(url: string): boolean {
  try {
    const cmd =
      process.platform === "darwin"
        ? "open"
        : process.platform === "win32"
          ? "rundll32.exe"
          : "xdg-open";
    execFileSync(cmd, process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url], {
      stdio: "ignore",
      timeout: 10000,
    });
    return true;
  } catch {
    return false;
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

/**
 * Default login: open browser → dashboard creates API key → redirect to localhost callback.
 */
async function browserLogin(jsonMode: boolean, explicit = false) {
  let server: Awaited<ReturnType<typeof startAuthServer>> | undefined;
  let key: string;
  let openFailed = false;
  try {
    server = await startAuthServer();
    const authUrl = `${getDashboardUrl()}/cli-auth?port=${server.port}&state=${server.state}`;
    if (!jsonMode) {
      consola.info("Opening browser to authenticate...");
      consola.info(`If the browser doesn't open, visit: ${authUrl}`);
    }
    if (!openBrowser(authUrl) && jsonMode) {
      openFailed = true;
      throw new Error("No local browser");
    }
    if (!jsonMode) consola.start("Waiting for authentication...");
    key = await server.waitForCallback();
  } catch (err) {
    server?.close();
    const timeout = err instanceof Error && err.message.startsWith("Login timed out");
    const message = timeout
      ? "Login timed out. Start sign-in again."
      : "Browser login failed. Run `creek login` in a local terminal.";
    if (jsonMode)
      jsonOutput(
        {
          ok: false,
          error: openFailed
            ? "browser_open_failed"
            : timeout
              ? "login_timeout"
              : "browser_login_failed",
          message,
        },
        1,
      );
    consola.error(message);
    process.exit(1);
  }
  return saveAndVerify(key, jsonMode, explicit);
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
async function saveAndVerify(apiKey: string, jsonMode = false, firstLogin = false) {
  const formatIssue = diagnoseTokenFormat(apiKey);
  if (isUnsendableTokenFormat(formatIssue)) {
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
  // Do not send a browser callback to a different API or replace a key
  // another process saved while the user was signing up.
  function checkFirstLogin() {
    if (!firstLogin || browserSignup()) return;
    const message = "Credentials or API changed during login. Check creek whoami --json.";
    if (jsonMode) jsonOutput({ ok: false, error: "browser_login_unavailable", message }, 1);
    consola.error(message);
    process.exit(1);
  }
  checkFirstLogin();
  const apiUrl = getApiUrl();
  const client = new CreekClient(apiUrl, apiKey);
  const session = await client.getSession();

  if (!session?.user) {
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

  checkFirstLogin();
  const config = readCliConfig();
  // Bind the key to the API it was verified against: getToken() refuses
  // to send it to any other (api_mismatch).
  writeCliConfig({ ...config, token: apiKey, tokenApiUrl: apiUrl });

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
