import { cronMatches, parseCron } from "@solcreek/deploy-core/cron";
import { scheduledProps } from "@solcreek/deploy-core/scheduled-entry";
import { getLimitsForPlan, productionScriptName } from "./parse.js";

/**
 * Projects' cron schedules, fired by Creek.
 *
 * Cloudflare does not fire cron triggers for scripts in a Workers for
 * Platforms namespace, so this worker's own cron (every minute) does: for each
 * project whose production deployment carries Creek's scheduled entry, every
 * schedule in `project.triggers` that matches the minute is sent to that
 * deployment's immutable script through the dispatch binding, with props naming
 * the schedule (deploy-core/scheduled-entry.ts). The script is chosen by the
 * production pointer at the time of the tick, so promote and rollback move
 * cron along with traffic.
 *
 * Schedules are a project setting (deploy, or PATCH /projects/:id/triggers);
 * the pointer chooses only the code that runs them. A production deployment
 * without the entry (deployed before it existed, or without cron) is skipped:
 * its fetch would take the call for an ordinary request.
 */

export interface CronEnv {
  DISPATCHER: {
    get(
      name: string,
      args?: { props?: Record<string, unknown> },
      options?: { limits?: { cpuMs?: number; subRequests?: number } },
    ): { fetch(request: Request): Promise<Response> };
  };
  DB: D1Database;
  CREEK_DOMAIN: string;
}

interface CronRow {
  project: string;
  team: string;
  plan: string | null;
  deploymentId: string;
  triggers: string | null;
}

export interface CronRun {
  project: string;
  team: string;
  cron: string;
  scriptName: string;
  /** HTTP status of the scheduled entry's answer; absent when the call threw. */
  status?: number;
  error?: string;
}

const CRON_PROJECTS = `SELECT p.slug AS project, o.slug AS team, o.plan AS plan,
         p.productionDeploymentId AS deploymentId, p.triggers AS triggers
    FROM project p
    JOIN organization o ON o.id = p.organizationId
    JOIN deployment d ON d.id = p.productionDeploymentId
   WHERE d.scheduledEntry = 1 AND p.triggers IS NOT NULL`;

function cronsOf(triggers: string | null): string[] {
  if (!triggers) return [];
  try {
    const parsed = JSON.parse(triggers) as { cron?: unknown };
    return Array.isArray(parsed.cron)
      ? parsed.cron.filter((c): c is string => typeof c === "string")
      : [];
  } catch {
    return [];
  }
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Fire every project schedule due in the minute of `scheduledTime`. */
export async function runCronTick(env: CronEnv, scheduledTime: number): Promise<CronRun[]> {
  let rows: CronRow[];
  try {
    rows = (await env.DB.prepare(CRON_PROJECTS).all<CronRow>()).results;
  } catch (e: unknown) {
    // Before migration 0018 there is no deployment.scheduledEntry, and no
    // deployment has the entry either: nothing to fire.
    console.error(`[cron] could not read cron projects: ${errorText(e)}`);
    return [];
  }

  const minute = new Date(scheduledTime - (scheduledTime % 60_000));
  const due: Omit<CronRun, "status" | "error">[] = [];
  for (const row of rows) {
    for (const cron of cronsOf(row.triggers)) {
      const schedule = parseCron(cron);
      if (!schedule || !cronMatches(schedule, minute)) continue;
      due.push({
        project: row.project,
        team: row.team,
        cron,
        scriptName: productionScriptName(row.project, row.team, row.deploymentId),
      });
    }
  }

  const planOf = new Map(rows.map((r) => [`${r.project}/${r.team}`, r.plan ?? "free"]));
  return Promise.all(
    due.map(async (run): Promise<CronRun> => {
      const limits = getLimitsForPlan(planOf.get(`${run.project}/${run.team}`) ?? "free");
      try {
        const worker = env.DISPATCHER.get(
          run.scriptName,
          { props: scheduledProps(run.cron, minute.getTime()) },
          { limits },
        );
        const res = await worker.fetch(
          new Request(`https://${run.project}-${run.team}.${env.CREEK_DOMAIN}/__creek/scheduled`, {
            method: "POST",
          }),
        );
        const outcome = { ...run, status: res.status };
        if (res.status === 204) {
          console.log(`[cron] ${run.scriptName} "${run.cron}" ran`);
        } else {
          const body = (await res.text()).slice(0, 500);
          console.error(`[cron] ${run.scriptName} "${run.cron}" answered ${res.status}: ${body}`);
        }
        return outcome;
      } catch (e: unknown) {
        console.error(`[cron] ${run.scriptName} "${run.cron}" failed: ${errorText(e)}`);
        return { ...run, error: errorText(e) };
      }
    }),
  );
}
