/**
 * GitHub API client for Creek's GitHub App integration.
 *
 * Handles: JWT creation (RS256), installation token exchange, repo operations,
 * commit statuses, and PR comments.
 */

import type { Env } from "../../types.js";

const GITHUB_API = "https://api.github.com";

// --- JWT Creation (RS256) ---

/**
 * Wrap a PKCS#1 RSAPrivateKey DER in a PKCS#8 PrivateKeyInfo envelope.
 *
 * PKCS#8 = SEQUENCE { INTEGER 0, AlgorithmIdentifier(rsaEncryption), OCTET STRING(pkcs1) }
 * Web Crypto's importKey("pkcs8", ...) only accepts PKCS#8, so GitHub's default
 * PKCS#1 download must be wrapped in-memory.
 */
function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array<ArrayBuffer> {
  // AlgorithmIdentifier for rsaEncryption (OID 1.2.840.113549.1.1.1) + NULL params
  const algId = new Uint8Array([
    0x30,
    0x0d, // SEQUENCE, length 13
    0x06,
    0x09,
    0x2a,
    0x86,
    0x48,
    0x86,
    0xf7,
    0x0d,
    0x01,
    0x01,
    0x01, // OID
    0x05,
    0x00, // NULL
  ]);
  const version = new Uint8Array([0x02, 0x01, 0x00]); // INTEGER 0

  const encodeDerLen = (tag: number, len: number): Uint8Array => {
    if (len < 0x80) return new Uint8Array([tag, len]);
    if (len < 0x100) return new Uint8Array([tag, 0x81, len]);
    return new Uint8Array([tag, 0x82, (len >> 8) & 0xff, len & 0xff]);
  };

  const octetStringHeader = encodeDerLen(0x04, pkcs1.length);
  const innerLen = version.length + algId.length + octetStringHeader.length + pkcs1.length;
  const outerHeader = encodeDerLen(0x30, innerLen);

  const out = new Uint8Array(outerHeader.length + innerLen);
  let off = 0;
  out.set(outerHeader, off);
  off += outerHeader.length;
  out.set(version, off);
  off += version.length;
  out.set(algId, off);
  off += algId.length;
  out.set(octetStringHeader, off);
  off += octetStringHeader.length;
  out.set(pkcs1, off);
  return out;
}

/**
 * Create a GitHub App JWT for authenticating as the App.
 * Signed with RS256 using the App's RSA private key.
 *
 * Accepts both PKCS#1 (`BEGIN RSA PRIVATE KEY` — GitHub's default download)
 * and PKCS#8 (`BEGIN PRIVATE KEY`) PEM formats. PKCS#1 is wrapped in-memory.
 */
export async function createAppJWT(appId: string, privateKeyPem: string): Promise<string> {
  const isPkcs1 = privateKeyPem.includes("BEGIN RSA PRIVATE KEY");

  const pemBody = privateKeyPem
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "")
    .replace(/-----BEGIN RSA PRIVATE KEY-----/, "")
    .replace(/-----END RSA PRIVATE KEY-----/, "")
    .replace(/\s/g, "");

  // Copy into a fresh ArrayBuffer-backed Uint8Array so Web Crypto's stricter
  // `Uint8Array<ArrayBuffer>` type (as of TS 5.8 / workers-types 2026) accepts it.
  const raw = Uint8Array.from(atob(pemBody), (c) => c.charCodeAt(0));
  const keyData: Uint8Array<ArrayBuffer> = isPkcs1 ? pkcs1ToPkcs8(raw) : new Uint8Array(raw);

  const key = await crypto.subtle.importKey(
    "pkcs8",
    keyData,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(
    JSON.stringify({
      iss: appId,
      iat: now - 60, // 60s clock skew tolerance
      exp: now + 600, // 10 min max
    }),
  );

  const data = new TextEncoder().encode(`${header}.${payload}`);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, data);
  const sigB64 = base64url(sig);

  return `${header}.${payload}.${sigB64}`;
}

// --- Installation Token Exchange ---

// Cache: installationId → { token, expiresAt }
const tokenCache = new Map<number, { token: string; expiresAt: number }>();

/**
 * Exchange a GitHub App JWT for an installation access token.
 * Tokens are cached for 50 minutes (they expire after 1 hour).
 */
export async function exchangeInstallationToken(env: Env, installationId: number): Promise<string> {
  // Check cache
  const cached = tokenCache.get(installationId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.token;
  }

  const jwt = await createAppJWT(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY);

  const res = await fetch(`${GITHUB_API}/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "Creek-Deploy",
    },
  });

  if (!res.ok) {
    throw new Error(`Failed to exchange installation token: ${res.status} ${await res.text()}`);
  }

  const { token } = (await res.json()) as { token: string };

  // Cache for 50 minutes (tokens expire after 1 hour)
  tokenCache.set(installationId, {
    token,
    expiresAt: Date.now() + 50 * 60 * 1000,
  });

  return token;
}

/** Clear token cache (for testing) */
export function clearTokenCache(): void {
  tokenCache.clear();
}

export interface GitHubAppInstallation {
  id: number;
  account: {
    id: number;
    login: string;
    type: string;
  };
}

/**
 * Look up a GitHub App installation using the App JWT.
 * Returns null if the installation does not exist or cannot be read.
 */
export async function getAppInstallation(
  env: Env,
  installationId: number,
): Promise<GitHubAppInstallation | null> {
  const jwt = await createAppJWT(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY);

  const res = await fetch(`${GITHUB_API}/app/installations/${installationId}`, {
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "Creek-Deploy",
    },
  });

  if (!res.ok) return null;

  const data = (await res.json()) as {
    id: number;
    account?: { id?: number; login?: string; type?: string };
  };
  if (
    typeof data.id !== "number" ||
    typeof data.account?.id !== "number" ||
    typeof data.account.login !== "string" ||
    typeof data.account.type !== "string"
  ) {
    return null;
  }

  return {
    id: data.id,
    account: {
      id: data.account.id,
      login: data.account.login,
      type: data.account.type,
    },
  };
}

/**
 * Exchange a GitHub user-authorization OAuth code for a user access token.
 * Returns null if the exchange fails.
 */
export async function exchangeUserOAuthCode(
  clientId: string,
  clientSecret: string,
  code: string,
): Promise<string | null> {
  const res = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "Creek-Deploy",
    },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      code,
    }),
  });

  if (!res.ok) return null;

  const data = (await res.json()) as { access_token?: unknown };
  if (typeof data.access_token === "string" && data.access_token.length > 0) {
    return data.access_token;
  }
  return null;
}

/**
 * Look up the GitHub App installation ID covering a specific repository.
 * Returns null if the App is not installed on that repository or cannot be read.
 */
export async function getRepoInstallationId(
  env: Env,
  owner: string,
  repo: string,
): Promise<number | null> {
  const jwt = await createAppJWT(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY);

  const res = await fetch(
    `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/installation`,
    {
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "Creek-Deploy",
      },
    },
  );

  if (!res.ok) return null;

  const data = (await res.json()) as { id?: unknown };
  return typeof data.id === "number" && Number.isSafeInteger(data.id) ? data.id : null;
}

/**
 * Look up the matching installation accessible to the authenticated GitHub user.
 * Returns null if the installation is not accessible to that user.
 */
export async function userHasInstallationAccess(
  userAccessToken: string,
  installationId: number,
): Promise<GitHubAppInstallation | null> {
  let seen = 0;
  let page = 1;

  while (page <= 10) {
    const res = await githubFetch(userAccessToken, `/user/installations?per_page=100&page=${page}`);
    if (!res.ok) return null;

    const data = (await res.json()) as {
      installations?: Array<{
        id?: number;
        account?: { id?: number; login?: string; type?: string };
      }>;
      total_count?: number;
    };
    const installations = Array.isArray(data.installations) ? data.installations : [];
    const found = installations.find((inst) => inst.id === installationId);
    if (found) {
      if (
        typeof found.id === "number" &&
        typeof found.account?.id === "number" &&
        typeof found.account.login === "string" &&
        typeof found.account.type === "string"
      ) {
        return {
          id: found.id,
          account: {
            id: found.account.id,
            login: found.account.login,
            type: found.account.type,
          },
        };
      }
      return null;
    }

    seen += installations.length;
    const total = typeof data.total_count === "number" ? data.total_count : seen;
    if (seen >= total || installations.length < 100) break;
    page++;
  }

  return null;
}

/**
 * Fetch the authenticated GitHub user's numeric ID as a string.
 */
export async function getAuthenticatedGitHubUserId(
  userAccessToken: string,
): Promise<string | null> {
  const res = await githubFetch(userAccessToken, "/user");
  if (!res.ok) return null;
  const data = (await res.json()) as { id?: unknown };
  return typeof data.id === "number" && Number.isSafeInteger(data.id) ? String(data.id) : null;
}

/**
 * Check whether the authenticated GitHub user is an active admin of `orgLogin`.
 */
export async function isGitHubOrgAdmin(
  userAccessToken: string,
  orgLogin: string,
): Promise<boolean> {
  const res = await githubFetch(
    userAccessToken,
    `/user/memberships/orgs/${encodeURIComponent(orgLogin)}`,
  );
  if (!res.ok) return false;
  const data = (await res.json()) as { role?: unknown; state?: unknown };
  return data.role === "admin" && data.state === "active";
}

// --- Repo Operations ---

export interface GitHubRepo {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
  default_branch: string;
  language: string | null;
  pushed_at: string | null;
}

/**
 * List repositories accessible to an installation.
 */
export async function listInstallationRepos(token: string): Promise<GitHubRepo[]> {
  const repos: GitHubRepo[] = [];
  let page = 1;

  while (page <= 10) {
    // Safety limit
    const res = await githubFetch(token, `/installation/repositories?per_page=100&page=${page}`);
    const data = (await res.json()) as { repositories: GitHubRepo[]; total_count: number };
    repos.push(...data.repositories);
    if (repos.length >= data.total_count || data.repositories.length < 100) break;
    page++;
  }

  return repos;
}

/**
 * Get basic repo info: GitHub's internal repo ID + default branch. Used at
 * connect time so we can store the stable `repoId` alongside the mutable
 * owner/name strings. Returns null when the repo can't be fetched.
 */
export async function getRepoInfo(
  token: string,
  owner: string,
  repo: string,
): Promise<{ id: number; defaultBranch: string } | null> {
  const res = await githubFetch(token, `/repos/${owner}/${repo}`);
  if (!res.ok) return null;
  const data = (await res.json()) as { id: number; default_branch: string };
  return { id: data.id, defaultBranch: data.default_branch };
}

/**
 * Get the latest commit on a branch. Returns {sha, message} or null if not found.
 */
export async function getLatestCommit(
  token: string,
  owner: string,
  repo: string,
  branch: string,
): Promise<{ sha: string; message: string } | null> {
  const res = await githubFetch(
    token,
    `/repos/${owner}/${repo}/commits/${encodeURIComponent(branch)}`,
  );
  if (!res.ok) return null;
  const data = (await res.json()) as { sha: string; commit: { message: string } };
  return { sha: data.sha, message: data.commit.message };
}

/**
 * Get file content from a repo. Returns null if file doesn't exist (404).
 */
export async function getRepoContents(
  token: string,
  owner: string,
  repo: string,
  path: string,
): Promise<string | null> {
  const res = await githubFetch(token, `/repos/${owner}/${repo}/contents/${path}`);

  if (res.status === 404) return null;
  if (!res.ok) return null;

  const data = (await res.json()) as { content?: string; encoding?: string };
  if (data.encoding === "base64" && data.content) {
    return atob(data.content.replace(/\n/g, ""));
  }
  return null;
}

// --- Commit Status ---

export type CommitStatusState = "pending" | "success" | "failure" | "error";

export async function createCommitStatus(
  token: string,
  owner: string,
  repo: string,
  sha: string,
  state: CommitStatusState,
  options: {
    targetUrl?: string;
    description?: string;
    context?: string;
  } = {},
): Promise<void> {
  await githubFetch(token, `/repos/${owner}/${repo}/statuses/${sha}`, {
    method: "POST",
    body: JSON.stringify({
      state,
      target_url: options.targetUrl,
      description: options.description?.slice(0, 140),
      context: options.context ?? "Creek",
    }),
  });
}

// --- PR Comments ---

/**
 * Create a comment on a PR. If a Creek comment already exists, update it.
 */
export async function createOrUpdatePRComment(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
  body: string,
): Promise<void> {
  // Check for existing Creek comment
  const commentsRes = await githubFetch(
    token,
    `/repos/${owner}/${repo}/issues/${prNumber}/comments`,
  );
  if (commentsRes.ok) {
    const comments = (await commentsRes.json()) as Array<{
      id: number;
      body: string;
      user: { login: string };
    }>;
    const existing = comments.find((c) => c.body.includes("<!-- creek-preview -->"));

    if (existing) {
      // Update existing comment
      await githubFetch(token, `/repos/${owner}/${repo}/issues/comments/${existing.id}`, {
        method: "PATCH",
        body: JSON.stringify({ body: `<!-- creek-preview -->\n${body}` }),
      });
      return;
    }
  }

  // Create new comment
  await githubFetch(token, `/repos/${owner}/${repo}/issues/${prNumber}/comments`, {
    method: "POST",
    body: JSON.stringify({ body: `<!-- creek-preview -->\n${body}` }),
  });
}

/**
 * Format a PR comment for a preview deployment.
 */
export function formatPreviewComment(
  previewUrl: string,
  buildTimeMs: number,
  framework: string | null,
  assetCount: number,
  serverFileCount: number,
): string {
  const buildTime = Math.round(buildTimeMs / 1000);
  const parts = [framework, `${assetCount} assets`];
  if (serverFileCount > 0) parts.push(`${serverFileCount} server files`);

  const displayUrl = previewUrl.replace(/^https?:\/\//, "");
  const fullUrl = previewUrl.startsWith("http") ? previewUrl : `https://${previewUrl}`;

  return [
    `### ⬡ Creek Preview`,
    "",
    `| Status | URL |`,
    `|--------|-----|`,
    `| ✅ Ready | [${displayUrl}](${fullUrl}) |`,
    "",
    buildTime > 0 ? `**Built in ${buildTime}s** · ${parts.join(" · ")}` : parts.join(" · "),
    "",
    `<sub>Deployed by [Creek](https://creek.dev)</sub>`,
  ].join("\n");
}

/**
 * Find the open PR number for a given branch. Returns null if no open PR.
 */
export async function findPRForBranch(
  token: string,
  owner: string,
  repo: string,
  branch: string,
): Promise<number | null> {
  const res = await githubFetch(
    token,
    `/repos/${owner}/${repo}/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=open&per_page=1`,
  );
  if (!res.ok) return null;
  const prs = (await res.json()) as Array<{ number: number }>;
  return prs.length > 0 ? prs[0].number : null;
}

// --- Helpers ---

async function githubFetch(token: string, path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${GITHUB_API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "Creek-Deploy",
      "Content-Type": "application/json",
      ...((init?.headers as Record<string, string>) || {}),
    },
  });
}

function base64url(input: string | ArrayBuffer): string {
  const str =
    typeof input === "string" ? btoa(input) : btoa(String.fromCharCode(...new Uint8Array(input)));
  return str.replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}
