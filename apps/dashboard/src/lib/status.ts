/**
 * What colour a status is, everywhere: each status (a deployment's, a
 * creekd app's, a project's) has one tone, and the tone picks the semantic
 * colour tokens. An unknown status is neutral.
 */

export type Tone = "success" | "warning" | "info" | "danger" | "neutral";

const TONES: Record<string, Tone> = {
  // deployments
  active: "success",
  queued: "warning",
  uploading: "info",
  provisioning: "info",
  deploying: "info",
  failed: "danger",
  cancelled: "neutral",
  // creekd apps
  running: "success",
  starting: "warning",
  stopping: "warning",
  crash_loop: "danger",
  stopped: "neutral",
  // hosted projects without a production deployment
  inactive: "neutral",
};

export function statusTone(status: string): Tone {
  return TONES[status] ?? "neutral";
}

const DOT: Record<Tone, string> = {
  success: "bg-success",
  warning: "bg-warning",
  info: "bg-info",
  danger: "bg-destructive",
  neutral: "bg-muted-foreground/50",
};

const BADGE: Record<Tone, string> = {
  success: "bg-success/10 text-success-foreground border-success/30",
  warning: "bg-warning/10 text-warning-foreground border-warning/30",
  info: "bg-info/10 text-info-foreground border-info/30",
  danger: "bg-destructive/10 text-destructive-foreground border-destructive/30",
  neutral: "bg-muted text-muted-foreground border-border",
};

/** Background class of a status dot. */
export const statusDot = (status: string) => DOT[statusTone(status)];

/** Background, text and border classes of a status badge. */
export const statusBadge = (status: string) => BADGE[statusTone(status)];
