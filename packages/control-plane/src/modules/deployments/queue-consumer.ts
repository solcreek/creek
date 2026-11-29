import type { Env } from "../../types.js";
import { ensureQueueConsumer } from "../resources/cloudflare.js";

/**
 * deployment.scheduledEntry for a deployment that carries Creek's entry and
 * was deployed with the project's queue: the only kind that can consume it.
 * 1 marks the entry without a queue, including #174's cron-only entry, which
 * passes a queue call to the project's fetch.
 */
export const QUEUE_ENTRY = 2;

/**
 * Make the dispatch worker the consumer of the project's queue now that
 * `deploymentId` is production, when that deployment was deployed with the
 * queue and Creek's entry ({@link QUEUE_ENTRY}).
 *
 * A production deploy registers the consumer itself (deploy-job.ts). Promote
 * and rollback move the production pointer without deploying, so a project
 * whose first queue-capable deployment was a branch deploy gets its consumer
 * here. Branch deploys never register one: a consumer with no production
 * deployment to deliver to would spend the queue's retries and drop messages
 * that would otherwise wait.
 *
 * Returns "registered", "present" (already the consumer), or "skipped" (no
 * queue bound, or the deployment cannot consume it).
 */
export async function ensureConsumerForProduction(
  env: Env,
  projectId: string,
  deploymentId: string,
): Promise<"registered" | "present" | "skipped"> {
  const row = await env.DB.prepare(
    `SELECT r.cfResourceId AS queueId
       FROM deployment d
       JOIN project_resource_binding b ON b.projectId = d.projectId AND b.bindingName = 'QUEUE'
       JOIN resource r ON r.id = b.resourceId AND r.kind = 'queue'
      WHERE d.id = ? AND d.projectId = ? AND d.scheduledEntry = ?`,
  )
    .bind(deploymentId, projectId, QUEUE_ENTRY)
    .first<{ queueId: string | null }>();
  if (!row?.queueId) return "skipped";
  return (await ensureQueueConsumer(env, row.queueId)) ? "registered" : "present";
}

/**
 * {@link ensureConsumerForProduction} for a route that has already moved the
 * pointer: a failure is logged, never fails the request (the next production
 * deploy registers the consumer, and messages wait in the queue until then).
 */
export async function ensureConsumerAfterPointerMove(
  env: Env,
  projectId: string,
  deploymentId: string,
): Promise<void> {
  try {
    const outcome = await ensureConsumerForProduction(env, projectId, deploymentId);
    if (outcome === "registered") {
      console.log(`[queue] registered the consumer for ${projectId} (production ${deploymentId})`);
    }
  } catch (err) {
    console.error(
      `[queue] could not register the consumer for ${projectId} (production ${deploymentId}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}
