/**
 * What colour a status is, everywhere: each status (a deployment's, a
 * creekd app's, a project's) has one tone, and the tone picks the semantic
 * colour tokens. An unknown status is neutral.
 */

import type { components } from "./generated/creekd";

export type Tone = "success" | "warning" | "info" | "danger" | "neutral";

// Every status creekd reports, from its OpenAPI schema: a Record over the
// union, so a status creekd adds fails the typecheck until it has a tone.
const APP_TONES: Record<components["schemas"]["AppView"]["status"], Tone> = {
  running: "success",
  starting: "warning",
  crashed: "danger",
  "crash-looping": "danger",
  unhealthy: "danger",
  stopped: "neutral",
  unknown: "neutral",
};

const TONES: Record<string, Tone> = {
  ...APP_TONES,
  // deployments
  active: "success",
  queued: "warning",
  uploading: "info",
  provisioning: "info",
  deploying: "info",
  failed: "danger",
  cancelled: "neutral",
  // hosted projects without a production deployment
  inactive: "neutral",
};

export function statusTone(status: string): Tone {
  // Own keys only: a status from the API named like a prototype member
  // ("constructor") is unknown, so neutral, not a function.
  return Object.hasOwn(TONES, status) ? TONES[status] : "neutral";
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

const TEXT: Record<Tone, string> = {
  success: "text-success-foreground",
  warning: "text-warning-foreground",
  info: "text-info-foreground",
  danger: "text-destructive-foreground",
  neutral: "text-muted-foreground",
};

/** Text colour of a status word set inline in a sentence. */
export const statusText = (status: string) => TEXT[statusTone(status)];
