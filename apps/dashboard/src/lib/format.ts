/**
 * How the dashboard writes times, sizes, durations and counts: one function
 * for each, so a value reads the same on every page.
 */

/** "just now", "12s ago", "5m ago", "3h ago", "4d ago"; a date after 30 days. "" if unreadable. */
export function formatTimeAgo(when: Date | string | number, now: number = Date.now()): string {
  const t = new Date(when).getTime();
  if (Number.isNaN(t)) return "";
  const s = Math.floor((now - t) / 1000);
  if (s < 1) return "just now"; // includes a clock slightly ahead of ours
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(t).toLocaleDateString();
}

/** "512B", "1.5KB", "2.3MB", "1.2GB" (powers of 1024). */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  const units = ["KB", "MB", "GB", "TB"];
  let n = bytes / 1024;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(1)}${units[i]}`;
}

/** "850ms", "1.5s", "45s", "2m 3s", "3h 4m", "2d 3h". */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** A process's uptime: "—" when it is not up (under a second), else as formatDuration. */
export function formatUptime(ms: number): string {
  return ms < 1000 ? "—" : formatDuration(ms);
}

/** What started a deployment, as a person reads it. */
export function formatTrigger(triggerType: string): string {
  const labels: Record<string, string> = {
    cli: "CLI",
    github: "GitHub push",
    rollback: "Rollback",
    api: "API",
  };
  // Own keys only: the API stores any trigger string, and "constructor" or
  // "__proto__" must not resolve to a prototype member.
  return Object.hasOwn(labels, triggerType) ? labels[triggerType] : triggerType;
}

/**
 * A deployment's status as its row says it, or null to say nothing.
 * "active" alone does not tell production from the rest: production carries
 * its badge, and any other active deployment is "ready" (served at its own
 * URL). A rollback row records a rollback and serves nothing: no status.
 */
export function deploymentStatusText(d: {
  status: string;
  triggerType: string;
  isProduction: boolean;
}): string | null {
  if (d.status !== "active") return d.status;
  if (d.isProduction || d.triggerType === "rollback") return null;
  return "ready";
}

/** "Nov 29, 2026, 14:07:03": a full local time, for a tooltip. */
export function formatDateTime(when: Date | string | number): string {
  const t = new Date(when);
  return Number.isNaN(t.getTime())
    ? ""
    : t.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });
}

/** "950", "1.5K", "2.3M": request and error counts. */
export function formatCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return Math.round(n).toString();
}
