import {
  QUEUE_ANSWER_HEADER,
  type QueueCallResult,
  type QueueWireMessage,
  queueProps,
  queueWireMessage,
} from "@solcreek/deploy-core/creek-entry";
import type { CronEnv } from "./cron.js";
import { getLimitsForPlan, productionScriptName } from "./parse.js";

/**
 * Projects' queue batches, consumed by Creek.
 *
 * The Queues API cannot register a script in a Workers for Platforms namespace
 * as a consumer, so this worker is the consumer of every project queue (the
 * control plane registers it when a production deploy carries Creek's entry).
 * Each batch goes to the production deployment's immutable script through the
 * dispatch binding, with props naming the queue and the messages in the body
 * (deploy-core/creek-entry.ts). The script is chosen by the production pointer
 * when the batch arrives, so promote and rollback move consumption along with
 * traffic and cron.
 *
 * The entry answers one decision per message, which is applied here to the
 * real batch. When the batch cannot be delivered (no project owns the queue,
 * production lacks the entry, the call fails) it is retried after a delay, so
 * a deploy or a fix has time to land before the queue's retries run out.
 */

/** Seconds before a batch that could not be delivered is offered again. */
export const UNDELIVERED_RETRY_SECONDS = 300;

interface QueueOwnerRow {
  project: string;
  team: string;
  plan: string | null;
  deploymentId: string | null;
  entry: number | null;
}

// control-plane ensureQueue names a project's queue creek-q-{resource id[:8]}.
const QUEUE_NAME = /^creek-q-([0-9a-f]{8})$/;

const QUEUE_OWNER = `SELECT p.slug AS project, o.slug AS team, o.plan AS plan,
         p.productionDeploymentId AS deploymentId, d.scheduledEntry AS entry
    FROM resource r
    JOIN project_resource_binding b ON b.resourceId = r.id AND b.bindingName = 'QUEUE'
    JOIN project p ON p.id = b.projectId
    JOIN organization o ON o.id = p.organizationId
    LEFT JOIN deployment d ON d.id = p.productionDeploymentId
   WHERE r.kind = 'queue' AND substr(r.id, 1, 8) = ?`;

/** `value` as the entry's answer, or null when it is not one. */
export function parseQueueAnswer(value: unknown): QueueCallResult | null {
  if (!value || typeof value !== "object") return null;
  const { results, error } = value as { results?: unknown; error?: unknown };
  if (!Array.isArray(results)) return null;
  if (error !== null && typeof error !== "string") return null;
  for (const r of results) {
    if (!r || typeof r !== "object") return null;
    const { id, action, delaySeconds } = r as Record<string, unknown>;
    if (typeof id !== "string" || (action !== "ack" && action !== "retry")) return null;
    if (delaySeconds !== undefined && typeof delaySeconds !== "number") return null;
  }
  return { results: results as QueueCallResult["results"], error };
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export type DeliveryOutcome =
  | { delivered: true; scriptName: string; acked: number; retried: number; error: string | null }
  | { delivered: false; reason: string };

/** Deliver `batch` to the production deployment of the project that owns its queue. */
export async function deliverQueueBatch(
  env: CronEnv,
  batch: MessageBatch<unknown>,
): Promise<DeliveryOutcome> {
  const undelivered = (reason: string): DeliveryOutcome => {
    console.error(
      `[queue] ${batch.queue}: not delivered, retrying in ${UNDELIVERED_RETRY_SECONDS}s: ${reason}`,
    );
    batch.retryAll({ delaySeconds: UNDELIVERED_RETRY_SECONDS });
    return { delivered: false, reason };
  };

  const match = QUEUE_NAME.exec(batch.queue);
  if (!match) return undelivered("not a Creek project queue");

  let owners: QueueOwnerRow[];
  try {
    owners = (await env.DB.prepare(QUEUE_OWNER).bind(match[1]).all<QueueOwnerRow>()).results;
  } catch (e: unknown) {
    // Before migration 0018 there is no deployment.scheduledEntry.
    return undelivered(`could not read its project: ${errorText(e)}`);
  }
  if (owners.length !== 1) {
    return undelivered(owners.length === 0 ? "no project owns it" : "several projects bind it");
  }
  const owner = owners[0];
  if (!owner.deploymentId) return undelivered(`${owner.project} has no production deployment`);
  // 2: the entry, deployed with the queue (control-plane QUEUE_ENTRY). 1 is
  // the entry without one, or #174's cron-only entry.
  if (owner.entry !== 2) {
    return undelivered(
      `${owner.project}'s production deployment was not deployed with its queue; redeploy to deliver`,
    );
  }

  // A body that cannot travel as JSON never will: retried until the queue
  // drops it, with the reason logged.
  const wire: QueueWireMessage[] = [];
  const byId = new Map<string, Message<unknown>>();
  for (const message of batch.messages) {
    try {
      wire.push(queueWireMessage(message));
      byId.set(message.id, message);
    } catch (e: unknown) {
      console.error(
        `[queue] ${batch.queue}: message ${message.id} cannot be delivered: ${errorText(e)}`,
      );
      message.retry({ delaySeconds: UNDELIVERED_RETRY_SECONDS });
    }
  }
  if (wire.length === 0) return undelivered("no message could be encoded");

  const scriptName = productionScriptName(owner.project, owner.team, owner.deploymentId);
  const notAnswered = (reason: string): DeliveryOutcome => {
    for (const message of byId.values()) message.retry({ delaySeconds: UNDELIVERED_RETRY_SECONDS });
    console.error(`[queue] ${scriptName} ${reason}`);
    return { delivered: false, reason: `${scriptName} ${reason}` };
  };
  let answer: QueueCallResult | null;
  try {
    const worker = env.DISPATCHER.get(
      scriptName,
      { props: queueProps(batch.queue) },
      { limits: getLimitsForPlan(owner.plan ?? "free") },
    );
    const res = await worker.fetch(
      new Request(`https://${owner.project}-${owner.team}.${env.CREEK_DOMAIN}/__creek/queue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: wire }),
      }),
    );
    if (res.status !== 200) {
      const body = (await res.text()).slice(0, 500);
      console.error(`[queue] ${scriptName} answered ${res.status}: ${body}`);
      return notAnswered(`answered ${res.status}`);
    }
    // Without the header the call reached the project's own fetch: the
    // deployment carries the cron-only entry that predates queue delivery.
    if (res.headers.get(QUEUE_ANSWER_HEADER) !== "1") {
      return notAnswered("answered without Creek's queue entry (it predates queue delivery)");
    }
    answer = parseQueueAnswer(await res.json());
  } catch (e: unknown) {
    for (const message of byId.values()) message.retry({ delaySeconds: UNDELIVERED_RETRY_SECONDS });
    console.error(`[queue] ${scriptName} failed: ${errorText(e)}`);
    return { delivered: false, reason: errorText(e) };
  }
  if (!answer) return notAnswered("answered with a malformed queue result");

  let acked = 0;
  let retried = 0;
  for (const result of answer.results) {
    const message = byId.get(result.id);
    if (!message) continue;
    byId.delete(result.id);
    if (result.action === "ack") {
      message.ack();
      acked++;
    } else {
      message.retry(
        typeof result.delaySeconds === "number" ? { delaySeconds: result.delaySeconds } : undefined,
      );
      retried++;
    }
  }
  // A message the answer left out was not handled: offer it again.
  for (const message of byId.values()) {
    message.retry();
    retried++;
  }
  if (answer.error) console.error(`[queue] ${scriptName}: queue() failed: ${answer.error}`);
  console.log(`[queue] ${scriptName} ${batch.queue}: ${acked} acked, ${retried} retried`);
  return { delivered: true, scriptName, acked, retried, error: answer.error };
}
