/**
 * Every TanStack Query key the dashboard uses, in one place.
 *
 * Invalidation matches by prefix, so a key's place in this tree decides what
 * an invalidation reaches: invalidating `projects.all` refreshes every list of
 * projects, `project.detail(id)` refreshes that project and the keys nested
 * under it (its GitHub connection, its Access settings, its redirect setting).
 *
 * Two queries may share a key only if their query functions return the same
 * data: the cache serves one's result to the other. That is why the project
 * list has two keys: `projects.list()` is GET /projects as the API returns it,
 * `projects.apps()` is the same list mapped to AppView (or creekd's apps).
 */

type Team = { id: string };

export const queryKeys = {
  projects: {
    /** Prefix of every list of projects: invalidate this after creating or deleting one. */
    all: ["projects"] as const,
    /** GET /projects as returned (project switcher, resource attach picker). */
    list: () => ["projects", "list"] as const,
    /** The projects page's list: AppView in hosted mode, creekd's apps otherwise. */
    apps: () => ["projects", "apps"] as const,
  },

  project: {
    /** GET /projects/:id. A prefix of the keys below it. */
    detail: (projectId: string) => ["project", projectId] as const,
    githubConnection: (projectId: string) => ["project", projectId, "github-connection"] as const,
    /** GET /projects/:id with a team named: the Domains tab's redirect setting. */
    detailForTeam: (projectId: string, team: Team) => ["project", projectId, team.id] as const,
    access: (projectId: string, team: Team) => ["project", projectId, "access", team.id] as const,
  },

  deployments: (projectId: string) => ["deployments", projectId] as const,
  buildLog: (projectId: string, deploymentId: string) =>
    ["build-log", projectId, deploymentId] as const,
  env: (projectId: string) => ["env", projectId] as const,
  bindings: (projectId: string) => ["bindings", projectId] as const,
  traffic: (projectId: string, period: string) => ["traffic", projectId, period] as const,
  performance: (projectId: string, period: string) => ["performance", projectId, period] as const,
  cronLogs: (projectId: string) => ["cron-logs", projectId] as const,
  logs: (projectId: string, range: string, errorsOnly: boolean, search: string) =>
    ["logs", projectId, range, errorsOnly, search] as const,

  /** creekd mode: one app, its stats and its log tail. */
  app: (projectId: string) => ["app", projectId] as const,
  appStats: (projectId: string) => ["app-stats", projectId] as const,
  creekdLogs: (projectId: string, tail: number) => ["creekd-logs", projectId, tail] as const,

  domains: {
    /** Prefix of a project's domain list and each domain's DNS records. */
    list: (teamId: string, projectId: string) => ["domains", teamId, projectId] as const,
    one: (teamId: string, projectId: string, domainId: string) =>
      ["domains", teamId, projectId, domainId] as const,
  },

  resources: {
    all: ["resources"] as const,
    detail: (resourceId: string) => ["resource", resourceId] as const,
    metrics: (resourceId: string) => ["resource-metrics", resourceId] as const,
  },

  cloudflare: {
    status: (team: Team) => ["integrations", "cloudflare", team.id] as const,
  },

  github: {
    installations: () => ["github-installations"] as const,
    installationRepos: (installationId: string | number | null) =>
      ["github-installation-repos", installationId] as const,
    repos: (installationId: string | number) => ["github-repos", installationId] as const,
    /** owner and repo are unset until a repository is picked (the query waits for them). */
    repoScan: (owner: string | undefined, repo: string | undefined) =>
      ["repo-scan", owner, repo] as const,
  },

  apiKeys: () => ["api-keys"] as const,
};
