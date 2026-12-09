import type { D1Database, DurableObjectNamespace, R2Bucket } from "@cloudflare/workers-types";

export interface Env {
  // Cloudflare bindings
  DB: D1Database;
  ASSETS: R2Bucket;
  /**
   * Per-tenant log archive. Two prefixes share this bucket:
   *   - `logs/{team}/{project}/...`   — runtime logs (tail-worker writes, control-plane reads)
   *   - `builds/{team}/{project}/...` — build logs (control-plane read+write)
   * Optional because dev/test envs run without it.
   */
  LOGS_BUCKET?: R2Bucket;
  CREEK_DOMAIN: string;
  CREEK_REALTIME_URL?: string;
  REALTIME_MASTER_KEY?: string;
  CLOUDFLARE_API_TOKEN: string;
  CLOUDFLARE_ZONE_ID: string;
  CLOUDFLARE_ACCOUNT_ID: string;
  DISPATCH_NAMESPACE: string;
  /**
   * The dispatch worker's script name, registered as the consumer of every
   * project queue (dispatch-worker queue.ts). Default: creek-dispatch.
   */
  QUEUE_CONSUMER_SCRIPT?: string;

  /**
   * Which execution substrate this Creek instance deploys to. Absent /
   * "cloudflare-wfp" = the default Workers-for-Platforms path (creek.dev).
   * "creekd-fleet" = the self-host-on-VM / June Cloud target (spawns the app on
   * a creekd fleet); hard-requires only CREEKD_ADMIN_URL — the rest of the
   * CREEKD_* config below is optional. See modules/deployments/creekd-fleet.ts
   * and docs/june-cloud-on-creek.md.
   */
  DEPLOY_TARGET?: "cloudflare-wfp" | "creekd-fleet" | "local";

  // --- creekd-fleet target config (only read when DEPLOY_TARGET="creekd-fleet") ---
  /** creekd admin API base, e.g. "https://fleet-1.june.app:9080". */
  CREEKD_ADMIN_URL?: string;
  /** creekd dispatch base for health polling, e.g. "https://fleet-1.june.app:9000". */
  CREEKD_DISPATCH_URL?: string;
  /** Bearer token for the creekd admin API. */
  CREEKD_TOKEN?: string;
  /** Command that launches the June server on the fleet host (default "bun"). */
  CREEKD_JUNE_COMMAND?: string;
  /** Entry path the command runs on the fleet host (default "server.js"). */
  CREEKD_JUNE_ENTRY?: string;

  // Better Auth
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;

  // Cloudflare Turnstile (Dashboard + Marketing Web Deploy)
  TURNSTILE_DASHBOARD_SECRET?: string;
  TURNSTILE_DASHBOARD_HOSTNAMES?: string;
  TURNSTILE_WWW_SECRET?: string;
  TURNSTILE_WWW_HOSTNAMES?: string;

  // OAuth providers
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;

  // GitHub App (separate from OAuth login)
  GITHUB_APP_ID: string;
  GITHUB_APP_PRIVATE_KEY: string; // PEM (PKCS#1 or PKCS#8 — auto-detected)
  GITHUB_WEBHOOK_SECRET: string;
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;

  // "Connect Cloudflare" OAuth client (modules/cloudflare-connection). Both
  // unset = the feature answers 503 not_configured.
  CLOUDFLARE_OAUTH_CLIENT_ID?: string;
  CLOUDFLARE_OAUTH_CLIENT_SECRET?: string;
  /** Space-separated scope ids; overrides DEFAULT_SCOPES in cloudflare-connection/oauth.ts. */
  CLOUDFLARE_OAUTH_SCOPES?: string;
  /**
   * One CloudflareGrant Durable Object per team: holds and refreshes its
   * Cloudflare tokens. Optional at the type level only — the local dev server
   * and tests pass createInMemoryGrantNamespace(); without it the feature
   * throws rather than falling back silently.
   */
  CLOUDFLARE_GRANTS?: DurableObjectNamespace;
  /** Where the OAuth callback sends the browser back to. Default https://app.creek.dev. */
  DASHBOARD_URL?: string;

  // Web deploy (public, no auth required)
  BUILD_STATUS: KVNamespace;
  REMOTE_BUILDER: Fetcher;
  WEB_BUILDS: Queue;
  SANDBOX_API_URL: string;
  INTERNAL_SECRET: string;

  /**
   * CLI deploy jobs (creek-deploy-jobs). The deploy job MUST NOT run in the
   * request's waitUntil: workerd cancels waitUntil work ~30s after the response
   * is sent, which silently killed activation of large workers mid-flight
   * (observed live in the tail: "waitUntil() tasks did not complete within the
   * allowed time ... and have been cancelled"). A queue consumer gets its own
   * invocation with a wall-clock budget in the minutes, plus redelivery if it
   * dies. Optional so local/test envs without a queue binding fall back to
   * waitUntil (fine for small test bundles).
   */
  DEPLOY_JOBS?: Queue;

  // Encryption
  ENCRYPTION_KEY?: string;

  // Audit
  IP_HASH_SALT?: string;
}

// Re-export AuthUser for backward compatibility
export type { AuthUser } from "./modules/tenant/types.js";
