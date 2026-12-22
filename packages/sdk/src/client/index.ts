import type {
  Project,
  Deployment,
  CustomDomain,
  DomainDetail,
  DomainDnsInstruction,
  ActivateDomainResult,
  SetPrimaryDomainResult,
  DomainRedirectResult,
  CreateProjectRequest,
  CreateProjectResponse,
  CreateDeploymentResponse,
  DeploymentStatusResponse,
  EnvTarget,
  LogEntry,
  LogQueryFilters,
  LogQueryResponse,
  MetricsResponse,
} from "../types/index.js";
import {
  toDeploymentView,
  type DeploymentView,
  type WaitForDeploymentOptions,
  type WaitForDeploymentResult,
} from "./deployment.js";

export * from "./deployment.js";

export class CreekClient {
  private baseUrl: string;
  private token: string;

  constructor(baseUrl: string, token: string) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.token = token;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const headers: Record<string, string> = {
      "x-api-key": this.token,
    };

    const init: RequestInit = { method, headers, ...(signal ? { signal } : {}) };

    if (body !== undefined) {
      if (body instanceof ArrayBuffer || body instanceof Uint8Array) {
        headers["Content-Type"] = "application/octet-stream";
        // A Uint8Array/ArrayBuffer is a valid BodyInit (BufferSource); fetch
        // sends exactly the view's bytes, honouring byteOffset/byteLength. Pass
        // it through as-is — no copy, and correct for a pooled/offset Node Buffer
        // (unlike reaching into `.buffer`). The cast satisfies TS's stricter
        // Uint8Array<ArrayBufferLike> vs BodyInit generic; the runtime accepts it.
        init.body = body as BodyInit;
      } else {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
      }
    }

    const res = await fetch(`${this.baseUrl}${path}`, init);

    if (!res.ok) throw await apiErrorFrom(res, "unknown");

    return res.json() as Promise<T>;
  }

  // --- Auth ---

  /**
   * The key's session, or null when the API refuses the key (401, or JSON 403
   * for a key it will not use: INVALID_API_KEY, unreadable scopes, a team its
   * owner left). Non-JSON 403 responses (e.g. Cloudflare WAF/proxy block), 5xx,
   * and network errors throw: they say nothing about the key itself.
   */
  async getSession(
    signal?: AbortSignal,
  ): Promise<{ user: { id: string; name: string; email: string } } | null> {
    try {
      return await this.request("GET", "/api/auth/get-session", undefined, signal);
    } catch (err) {
      if (err instanceof CreekAuthError) return null;
      if (err instanceof CreekApiError && err.status === 403 && err.details.nonJson !== true) {
        return null;
      }
      throw err;
    }
  }

  // --- The API key in use ---

  /**
   * The key this client authenticates with, as the API sees it: its team
   * and scopes (null for a legacy key), the scopes the owner's current role
   * still lets it use, expiry and last use. Needs no scope.
   *
   * Throws CreekAuthError (401) for a key the API does not accept. A server
   * that predates key management answers with an error that
   * isApiKeySelfUnsupported() recognises.
   */
  async getApiKeySelf(): Promise<ApiKeySelf> {
    return this.request("GET", "/api-keys/self");
  }

  /**
   * Revoke the key this client authenticates with. Every later request with
   * it gets 401, including a second revoke (CreekAuthError).
   */
  async revokeApiKeySelf(signal?: AbortSignal): Promise<{ revoked: true; id: string }> {
    return this.request("DELETE", "/api-keys/self", undefined, signal);
  }

  // --- Projects ---

  async listProjects(): Promise<Project[]> {
    return this.request("GET", "/projects");
  }

  async createProject(data: CreateProjectRequest): Promise<CreateProjectResponse> {
    return this.request("POST", "/projects", data);
  }

  async getProject(idOrSlug: string): Promise<Project> {
    return this.request("GET", `/projects/${idOrSlug}`);
  }

  /**
   * Hard-delete a project (by id or slug). The backing team-owned
   * resources (D1/R2/KV) are NOT torn down — only the project row and its
   * custom-domain cleanup. Throws CreekApiError(404) if the project isn't
   * in the caller's team.
   */
  async deleteProject(idOrSlug: string): Promise<{ ok: boolean }> {
    return this.request("DELETE", `/projects/${idOrSlug}`);
  }

  async listDeployments(projectSlug: string): Promise<Deployment[]> {
    return this.request("GET", `/projects/${projectSlug}/deployments`);
  }

  /**
   * Trigger a deploy of the latest commit on the project's production branch
   * using its github_connection. The server runs handlePush in waitUntil, so
   * this returns as soon as the row has been dispatched — callers should poll
   * `listDeployments` to follow the status.
   */
  async deployFromGithub(
    projectIdOrSlug: string,
  ): Promise<{ ok: boolean; commitSha: string; branch: string }> {
    return this.request("POST", "/github/deploy-latest", { projectId: projectIdOrSlug });
  }

  async createDeployment(
    projectId: string,
    options?: { branch?: string; commitSha?: string; commitMessage?: string },
  ): Promise<CreateDeploymentResponse & { cacheHit?: boolean }> {
    return this.request("POST", `/projects/${projectId}/deployments`, options);
  }

  async uploadDeploymentBundle(
    projectId: string,
    deploymentId: string,
    bundle: Record<string, unknown>,
  ): Promise<{ ok: boolean; url: string; previewUrl: string }> {
    return this.request("PUT", `/projects/${projectId}/deployments/${deploymentId}/bundle`, bundle);
  }

  /**
   * Stage a single server file (worker.js / compiler wasm) as a separate binary
   * object, so the memory-heavy files stay out of the bundle JSON — the server
   * reads them as ArrayBuffers instead of base64-decoding a large blob in a
   * 128MB Worker. Call this once per server file BEFORE uploadDeploymentBundle,
   * then pass their names as the bundle's `serverFileNames`.
   */
  async uploadServerFile(
    projectId: string,
    deploymentId: string,
    name: string,
    bytes: ArrayBuffer | Uint8Array,
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: boolean }> {
    return this.request(
      "PUT",
      `/projects/${projectId}/deployments/${deploymentId}/serverfile?name=${encodeURIComponent(name)}`,
      bytes,
      options?.signal,
    );
  }

  // --- Environment Variables ---

  /**
   * One entry per key and target. `target` is absent from servers that
   * predate targets, where every variable applies to all deploys.
   */
  async listEnvVars(
    projectId: string,
  ): Promise<{ key: string; value: string; target?: EnvTarget }[]> {
    return this.request("GET", `/projects/${projectId}/env`);
  }

  /** `target` defaults to "all" on the server. */
  async setEnvVar(
    projectId: string,
    key: string,
    value: string,
    target?: EnvTarget,
  ): Promise<{ ok: boolean; key: string; target?: EnvTarget }> {
    return this.request("POST", `/projects/${projectId}/env`, {
      key,
      value,
      ...(target ? { target } : {}),
    });
  }

  /** Removes one target's value, or every target's when `target` is omitted. */
  async deleteEnvVar(
    projectId: string,
    key: string,
    target?: EnvTarget,
  ): Promise<{ ok: boolean; removed?: number }> {
    const query = target ? `?target=${encodeURIComponent(target)}` : "";
    return this.request("DELETE", `/projects/${projectId}/env/${encodeURIComponent(key)}${query}`);
  }

  // --- Queue ---

  async sendQueueMessage(
    projectId: string,
    message: unknown,
  ): Promise<{ ok: boolean; queueId: string }> {
    return this.request("POST", `/projects/${projectId}/queue/send`, { message });
  }

  // --- Triggers ---

  async updateCronTriggers(projectId: string, cron: string[]): Promise<TriggersUpdate> {
    return this.request("PATCH", `/projects/${projectId}/triggers`, { cron });
  }

  async updateTriggers(
    projectId: string,
    patch: { cron?: string[]; queue?: boolean },
  ): Promise<TriggersUpdate> {
    return this.request("PATCH", `/projects/${projectId}/triggers`, patch);
  }

  async getDeploymentStatus(
    projectId: string,
    deploymentId: string,
  ): Promise<DeploymentStatusResponse> {
    return this.request(
      "GET",
      `/projects/${encodeURIComponent(projectId)}/deployments/${encodeURIComponent(deploymentId)}`,
    );
  }

  /**
   * The full id of the deployment `idOrPrefix` names: a full uuid as is, a
   * shorter prefix (the 8-char short id) matched against the project's
   * newest 20 deployments. Throws CreekApiError 404 `not_found` when nothing
   * matches and 409 `ambiguous_id` when more than one does.
   */
  async resolveDeploymentId(
    projectSlug: string,
    idOrPrefix: string,
    signal?: AbortSignal,
  ): Promise<string> {
    // Only a uuid or a prefix of one: anything else would be put in a URL
    // path, where `../`, `?` or `#` could send this authenticated GET
    // somewhere else.
    if (!isDeploymentIdOrPrefix(idOrPrefix)) {
      throw new CreekApiError(
        400,
        "invalid_id",
        `'${idOrPrefix}' is not a deployment id: pass the full uuid or its 8-char short id (hex).`,
      );
    }
    // Ids are stored lowercase; the check above accepts either case.
    const wanted = idOrPrefix.toLowerCase();
    if (wanted.length === 36) return wanted;
    const list = await this.request<Deployment[]>(
      "GET",
      `/projects/${encodeURIComponent(projectSlug)}/deployments`,
      undefined,
      signal,
    );
    const matches = list.filter((d) => typeof d.id === "string" && d.id.startsWith(wanted));
    if (matches.length === 0) {
      throw new CreekApiError(
        404,
        "not_found",
        `No deployment matches id prefix '${idOrPrefix}' in project '${projectSlug}' (only the newest 20 are searched; pass the full id for an older one).`,
      );
    }
    if (matches.length > 1) {
      throw new CreekApiError(
        409,
        "ambiguous_id",
        `Id prefix '${idOrPrefix}' matches ${matches.length} deployments; pass more characters.`,
        { matches: matches.map((d) => d.id) },
      );
    }
    return matches[0].id;
  }

  /**
   * One deployment as an agent acts on it: status, `terminal`/`final`,
   * failedStep, errorCode/errorHint, url, commit and branch. Takes a full id
   * or a short-id prefix (see {@link resolveDeploymentId}).
   */
  async getDeployment(projectSlug: string, idOrPrefix: string): Promise<DeploymentView> {
    const id = await this.resolveDeploymentId(projectSlug, idOrPrefix);
    const res = await this.getDeploymentStatus(projectSlug, id);
    return toDeploymentView(projectSlug, id, res);
  }

  /**
   * Poll a deployment until it reaches a final status (active, failed,
   * cancelled) or the budget runs out. The budget covers everything: id
   * resolution, each read (aborted at the deadline, or 500 ms after it for a
   * read that starts there) and the pauses between.
   * A budget that runs out returns `timedOut: true` with the last read; it
   * never throws for that. API errors throw as usual.
   */
  async waitForDeployment(
    projectSlug: string,
    idOrPrefix: string,
    options: WaitForDeploymentOptions = {},
  ): Promise<WaitForDeploymentResult> {
    const timeoutMs = options.timeoutMs ?? 120_000;
    const intervalMs = options.intervalMs ?? 2_000;
    const started = Date.now();
    const deadline = started + timeoutMs;
    // A read started at the deadline still gets a short grace to answer.
    const remaining = () => Math.max(deadline - Date.now(), READ_GRACE_MS);
    let view: DeploymentView | null = null;
    const done = (timedOut: boolean): WaitForDeploymentResult => ({
      view,
      timedOut,
      waitedMs: Date.now() - started,
    });

    // One read, retried on a transient failure (a dropped connection, a 5xx,
    // a 429) until the deadline: waiting only reads, so a retry is always
    // safe. Null means the deadline cut a read off; the last transient error
    // is thrown when it is still failing at the deadline.
    const TIMED_OUT = Symbol("timed out");
    const read = async <T>(fn: (signal: AbortSignal) => Promise<T>) => {
      while (true) {
        try {
          return await fn(AbortSignal.timeout(remaining()));
        } catch (err) {
          if (isAbort(err)) return TIMED_OUT;
          const left = deadline - Date.now();
          if (!isTransient(err) || left <= 0) throw err;
          await new Promise((r) => setTimeout(r, Math.min(intervalMs, left)));
        }
      }
    };

    const id = await read((signal) => this.resolveDeploymentId(projectSlug, idOrPrefix, signal));
    if (id === TIMED_OUT) return done(true);

    while (true) {
      const res = await read((signal) =>
        this.request<DeploymentStatusResponse>(
          "GET",
          `/projects/${encodeURIComponent(projectSlug)}/deployments/${encodeURIComponent(id)}`,
          undefined,
          signal,
        ),
      );
      if (res === TIMED_OUT) return done(true);
      view = toDeploymentView(projectSlug, id, res);
      options.onPoll?.(view);
      if (view.terminal) return done(false);
      // Use the whole budget: the last pause is cut short so one more read
      // lands at the deadline instead of giving up an interval early.
      const left = deadline - Date.now();
      if (left <= 0) return done(true);
      await new Promise((r) => setTimeout(r, Math.min(intervalMs, left)));
    }
  }

  async promoteDeployment(projectId: string, deploymentId: string): Promise<{ ok: boolean }> {
    return this.request("POST", `/projects/${projectId}/deployments/${deploymentId}/promote`);
  }

  /**
   * Preview the rollback target without mutating. Implicit selection uses
   * the same unbounded query as POST /rollback (not the 20-row list page).
   */
  async planRollback(
    projectId: string,
    options?: { deploymentId?: string },
  ): Promise<{
    currentDeploymentId: string | null;
    targetDeploymentId: string | null;
    targetStatus: string | null;
  }> {
    const params = new URLSearchParams();
    if (options?.deploymentId) params.set("deploymentId", options.deploymentId);
    const q = params.toString();
    return this.request("GET", `/projects/${projectId}/rollback${q ? `?${q}` : ""}`);
  }

  async rollback(
    projectId: string,
    options?: { deploymentId?: string; message?: string },
  ): Promise<{
    ok: boolean;
    deploymentId: string;
    rolledBackTo: string;
    previousDeploymentId: string;
    url: string;
  }> {
    return this.request("POST", `/projects/${projectId}/rollback`, options ?? {});
  }

  // --- Logs ---

  /**
   * Read structured log entries for a project from the R2 archive
   * written by the tail-worker. Server applies team-scoped auth; the
   * URL never carries a teamSlug. See packages/control-plane/src/
   * modules/logs/routes.ts for the source-of-truth filter shape.
   */
  async getLogs(projectSlug: string, filters?: LogQueryFilters): Promise<LogQueryResponse> {
    const url = new URL(`/projects/${projectSlug}/logs`, "http://x"); // base discarded by request()
    if (filters?.since) url.searchParams.set("since", filters.since);
    if (filters?.until) url.searchParams.set("until", filters.until);
    if (filters?.deployment) url.searchParams.set("deployment", filters.deployment);
    if (filters?.branch) url.searchParams.set("branch", filters.branch);
    if (filters?.search) url.searchParams.set("search", filters.search);
    if (filters?.limit !== undefined) url.searchParams.set("limit", String(filters.limit));
    if (filters?.errors) url.searchParams.set("errors", "1");
    for (const o of filters?.outcomes ?? []) url.searchParams.append("outcome", o);
    for (const s of filters?.scriptTypes ?? []) url.searchParams.append("scriptType", s);
    for (const l of filters?.levels ?? []) url.searchParams.append("level", l);
    return this.request("GET", url.pathname + url.search);
  }

  /**
   * Mint a 5-min WebSocket subscribe token for `creek logs --follow`.
   * Returns the wsUrl ready to connect to.
   */
  async getLogsWsToken(projectSlug: string): Promise<{
    token: string;
    expiresAt: number;
    slug: string;
    wsUrl: string;
  }> {
    return this.request("GET", `/projects/${projectSlug}/logs/ws-token`);
  }

  // --- Metrics ---

  /**
   * Read aggregated metrics for a project — totals, time series, and
   * categorical breakdowns. Server enforces tenant isolation from the
   * authenticated session; callers pass only the project slug.
   *
   * `period` is one of 1h / 6h / 24h / 7d / 30d. Server returns both
   * zone-level request counts (including edge-cache hits) and AE-level
   * invocation counts so the caller can distinguish total traffic from
   * worker-executed traffic.
   */
  async getMetrics(
    projectSlug: string,
    period: "1h" | "6h" | "24h" | "7d" | "30d" = "24h",
  ): Promise<MetricsResponse> {
    return this.request("GET", `/projects/${projectSlug}/metrics?period=${period}`);
  }

  // --- Build Logs ---

  /**
   * Upload a build log for a deployment. Body is ndjson — one JSON
   * object per line: {ts, step, stream, level, msg, code?}.
   * Server scrubs secrets + gzips before writing R2.
   */
  async uploadBuildLog(
    deploymentId: string,
    ndjsonBody: string,
    opts: {
      status: "success" | "failed" | "running";
      errorCode?: string | null;
      errorStep?: string | null;
      startedAt?: number;
    },
  ): Promise<{ ok: boolean; bytes: number; lines: number; truncated: boolean }> {
    const qs = new URLSearchParams({ status: opts.status });
    if (opts.errorCode) qs.set("errorCode", opts.errorCode);
    if (opts.errorStep) qs.set("errorStep", opts.errorStep);
    if (opts.startedAt !== undefined) qs.set("startedAt", String(opts.startedAt));

    const res = await fetch(`${this.baseUrl}/builds/${deploymentId}/logs?${qs.toString()}`, {
      method: "POST",
      headers: {
        "x-api-key": this.token,
        "Content-Type": "application/x-ndjson",
      },
      body: ndjsonBody,
    });
    if (!res.ok) throw await apiErrorFrom(res, "build_log_upload_failed");
    return res.json() as Promise<{ ok: boolean; bytes: number; lines: number; truncated: boolean }>;
  }

  /**
   * Read archived build log for a deployment. Returns parsed entries
   * + metadata (status, sizes, truncation flag, CK-code on failure).
   * Caller must be in the deployment's team (server-side check).
   */
  async getBuildLog(
    projectSlug: string,
    deploymentId: string,
  ): Promise<{
    entries: Array<{
      ts: number;
      step: string;
      stream: string;
      level: string;
      msg: string;
      code?: string;
    }>;
    metadata: {
      deploymentId: string;
      status: "running" | "success" | "failed";
      startedAt: number;
      endedAt: number | null;
      bytes: number;
      lines: number;
      truncated: boolean;
      errorCode: string | null;
      errorStep: string | null;
      r2Key: string;
    } | null;
    message?: string;
  }> {
    return this.request(
      "GET",
      `/projects/${encodeURIComponent(projectSlug)}/deployments/${encodeURIComponent(deploymentId)}/logs`,
    );
  }

  // --- Resources v2 (team-owned) ---

  /**
   * The team's resources. `includeDeleted` adds deleted ones (status
   * "deleted"); their names stay reserved, so a re-run delete can tell
   * "already deleted" from "never existed".
   */
  async listResources(options: { includeDeleted?: boolean } = {}): Promise<{
    resources: Array<{
      id: string;
      teamId: string;
      kind: string;
      name: string;
      cfResourceId: string | null;
      cfResourceType: string | null;
      status: string;
      createdAt: number;
      updatedAt: number;
    }>;
  }> {
    return this.request(
      "GET",
      options.includeDeleted ? "/resources?include=deleted" : "/resources",
    );
  }

  /**
   * Create a team-owned resource. Creek provisions the Cloudflare resource
   * behind it; there is no way to point a resource at an existing one.
   */
  async createResource(input: {
    kind: "database" | "storage" | "cache" | "ai";
    name: string;
  }): Promise<{
    id: string;
    teamId: string;
    kind: string;
    name: string;
    status: string;
  }> {
    return this.request("POST", "/resources", input);
  }

  async getResource(id: string): Promise<{
    id: string;
    teamId: string;
    kind: string;
    name: string;
    cfResourceId: string | null;
    cfResourceType: string | null;
    status: string;
    bindings: Array<{ projectId: string; projectSlug: string; bindingName: string }>;
  }> {
    return this.request("GET", `/resources/${id}`);
  }

  async renameResource(id: string, name: string): Promise<{ id: string; name: string }> {
    return this.request("PATCH", `/resources/${id}`, { name });
  }

  /**
   * Delete a team-owned resource. The control plane's scheduled cleanup then
   * deletes the D1 database or KV namespace behind it, with its data,
   * irreversibly: normally within minutes, with failed attempts retried with
   * backoff. An R2 bucket is deleted only if it is empty; Cloudflare keeps a
   * bucket that still holds objects. Refused (409) while any project still
   * binds the resource.
   */
  async deleteResource(id: string): Promise<{ id: string; status: string }> {
    return this.request("DELETE", `/resources/${id}`);
  }

  async queryDatabase(
    resourceId: string,
    sql: string,
    params?: unknown[],
  ): Promise<{
    columns: string[];
    rows: Record<string, unknown>[];
    meta: { changes: number; duration: number; rows_read: number; rows_written: number };
  }> {
    return this.request("POST", `/resources/${resourceId}/query`, { sql, params });
  }

  async listBindings(projectSlug: string): Promise<{
    bindings: Array<{
      bindingName: string;
      resourceId: string;
      kind: string;
      name: string;
      status: string;
      createdAt: number;
    }>;
  }> {
    return this.request("GET", `/projects/${projectSlug}/bindings`);
  }

  async attachBinding(
    projectSlug: string,
    input: { resourceId: string; bindingName: string },
  ): Promise<{
    projectId: string;
    bindingName: string;
    resourceId: string;
    createdAt: number;
  }> {
    return this.request("POST", `/projects/${projectSlug}/bindings`, input);
  }

  async detachBinding(projectSlug: string, bindingName: string): Promise<{ ok: boolean }> {
    return this.request("DELETE", `/projects/${projectSlug}/bindings/${bindingName}`);
  }

  // --- Custom Domains ---

  async listDomains(projectId: string): Promise<CustomDomain[]> {
    return this.request("GET", `/projects/${projectId}/domains`);
  }

  async addDomain(
    projectId: string,
    hostname: string,
  ): Promise<{
    domain: CustomDomain;
    // Null once the domain is active. `txt` only on a first add where CF
    // returned an ownership record; `records` lists everything to set.
    verification?:
      | (DomainDnsInstruction & { txt?: { type: string; name: string; value: string } })
      | null;
    // True when the hostname was already on this project (add is idempotent).
    idempotent?: boolean;
  }> {
    return this.request("POST", `/projects/${projectId}/domains`, { hostname });
  }

  /**
   * Fetch a single domain with its DNS instruction. Unlike the one-time `add`
   * response, this is retrievable any time — the CNAME a tenant must set is
   * always available here.
   */
  async getDomain(projectId: string, domainId: string): Promise<DomainDetail> {
    return this.request("GET", `/projects/${projectId}/domains/${domainId}`);
  }

  async deleteDomain(projectId: string, domainId: string): Promise<{ ok: boolean }> {
    return this.request("DELETE", `/projects/${projectId}/domains/${domainId}`);
  }

  async activateDomain(projectId: string, domainId: string): Promise<ActivateDomainResult> {
    return this.request("POST", `/projects/${projectId}/domains/${domainId}/activate`);
  }

  /**
   * Make a domain the project's primary one: the address its default
   * `{project}-{team}` hostname redirects to once the domain is active.
   */
  async setPrimaryDomain(projectId: string, domainId: string): Promise<SetPrimaryDomainResult> {
    return this.request("POST", `/projects/${projectId}/domains/${domainId}/primary`);
  }

  /**
   * Turn the redirect from the project's default hostname to its primary
   * domain on or off. Off, the default hostname serves alongside the primary
   * domain, marked noindex.
   */
  async setDomainRedirect(
    projectId: string,
    redirectToPrimary: boolean,
  ): Promise<DomainRedirectResult> {
    return this.request("PATCH", `/projects/${projectId}/domains`, { redirectToPrimary });
  }
}

/** PATCH /projects/:id/triggers. */
export interface TriggersUpdate {
  ok: boolean;
  cron: string[];
  queue: boolean;
  /**
   * The schedules are saved but will not run until the project is redeployed:
   * its production deployment predates Creek's scheduled entry, or there is none.
   */
  cronRequiresRedeploy: boolean;
  queueRequiresRedeploy: boolean;
}

/** The team a scoped key is pinned to. */
export interface ApiKeyTeam {
  id: string;
  slug: string | null;
}

/** GET /api-keys/self: the key making the request. */
export interface ApiKeySelf {
  id: string;
  name: string | null;
  /** The first characters of the key, as stored at creation. */
  start: string | null;
  prefix: string | null;
  /** A legacy key has no scopes and carries its owner's full access in every team. */
  legacy: boolean;
  /** The pinned team; null for a legacy key. */
  team: ApiKeyTeam | null;
  /** Stored scopes; null for a legacy key. */
  scopes: string[] | null;
  /** The owner's current role in the pinned team (null: legacy, or no longer a member). */
  role: string | null;
  /** Scopes the key can use now (its scopes the owner's role still allows); null for a legacy key. */
  effectiveScopes: string[] | null;
  access: "scoped" | "full" | "none";
  enabled: boolean;
  expiresAt: string | null;
  expired: boolean;
  createdAt: string | null;
  lastUsedAt: string | null;
  warning?: string;
  unreadable?: true;
}

/**
 * Whether a failed getApiKeySelf / revokeApiKeySelf means the server has no
 * such endpoint (it predates key management): a 404 or 405, or a route the
 * server will not open to API keys at all.
 */
export function isApiKeySelfUnsupported(err: unknown): boolean {
  if (!(err instanceof CreekApiError)) return false;
  return err.status === 404 || err.status === 405 || err.code === "route_not_scoped";
}

/**
 * The error a failed Creek API response becomes: the body's `error` as the
 * code (else `fallbackCode`), its `message` (else the status text), and its
 * other fields as `details`. A 401 is a CreekAuthError.
 */
/** How long a deployment read that starts at the wait's deadline may take. */
const READ_GRACE_MS = 500;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A full deployment uuid, or a prefix of one (hex digits and its dashes). */
export function isDeploymentIdOrPrefix(id: string): boolean {
  if (id.length === 36) return UUID.test(id);
  if (id.length === 0 || id.length > 36) return false;
  // A prefix of a uuid: the full shape, cut short.
  return UUID.test(id + "00000000-0000-0000-0000-000000000000".slice(id.length));
}

/**
 * A failure that can pass on its own: fetch's TypeError (the server was not
 * reached, or the connection broke mid-response), a 5xx, or a 429.
 */
function isTransient(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  return err instanceof CreekApiError && (err.status >= 500 || err.status === 429);
}

/** A request aborted by its signal (AbortSignal.timeout fires a TimeoutError). */
function isAbort(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

async function apiErrorFrom(res: Response, fallbackCode: string): Promise<Error> {
  const body = (await res.json().catch(() => null)) as unknown;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const { error, code: bodyCode, message, ...details } = body as Record<string, unknown>;
    const code =
      typeof error === "string" ? error : typeof bodyCode === "string" ? bodyCode : fallbackCode;
    const text = typeof message === "string" ? message : res.statusText;
    if (res.status === 401) return new CreekAuthError(text);
    return new CreekApiError(res.status, code, text, details);
  }
  const contentType = res.headers.get("content-type");
  const cfRay = res.headers.get("cf-ray");
  const cfMitigated = res.headers.get("cf-mitigated");
  const details: Record<string, unknown> = {
    nonJson: true,
    ...(contentType ? { contentType } : {}),
    ...(cfRay ? { cfRay } : {}),
    ...(cfMitigated ? { cfMitigated } : {}),
  };
  if (res.status === 401) return new CreekAuthError(res.statusText);
  return new CreekApiError(res.status, fallbackCode, res.statusText, details);
}

export class CreekApiError extends Error {
  /**
   * `details` holds the error response's other fields, for the error codes
   * that carry them: `insufficient_scope` / `insufficient_role` (`required`,
   * `granted`), `binding_conflict` (`conflicts`), a preview's refusal
   * (`newBindings`).
   */
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "CreekApiError";
  }
}

/**
 * Thrown on 401 responses. CLI should catch this and prompt re-login.
 */
export class CreekAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CreekAuthError";
  }
}
