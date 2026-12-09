/**
 * Per-sandbox CF resource provisioning.
 *
 * Given a bundle's declared binding requirements (e.g. EmDash needs a
 * D1 "DB" + R2 "MEDIA" + KV "SESSION"), allocate one ephemeral
 * Cloudflare resource per binding scoped to this sandbox. The result
 * is both:
 *
 *   1. A `WfPBinding[]` that the deploy-core passes to the CF Workers
 *      API when uploading the tenant script.
 *   2. A `ProvisionedResources` record stored in the `deployments`
 *      table so `cleanup.ts` can delete everything when the sandbox
 *      expires 60 minutes later.
 *
 * Naming convention: `sbox-{sandboxId}-{bindingName}` (lowercase). The
 * `sbox-` prefix makes orphaned resources easy to spot in the CF
 * dashboard / API when debugging or doing emergency cleanup.
 *
 * Failures during provisioning abort the whole deploy — a half-wired
 * sandbox would crash with 1101 on every request, which is worse than
 * an explicit "provisioning failed" error.
 */

import {
  createD1Database,
  createR2Bucket,
  createKVNamespace,
  type WfPBinding,
} from "@solcreek/deploy-core";
import { aliasPartner, deprecatedAliasBindings } from "@solcreek/sdk/bindings";
import type { Env } from "./types.js";

export const MAX_SANDBOX_D1 = 1;
export const MAX_SANDBOX_R2 = 1;
export const MAX_SANDBOX_KV = 1;
export const MAX_SANDBOX_RESOURCES = 3;

export interface BindingRequirement {
  type: string;
  bindingName: string;
}

/** Shape of `deployments.provisionedResources` JSON column. */
export interface ProvisionedResources {
  d1?: Array<{ binding: string; name: string; id: string }>;
  r2?: Array<{ binding: string; name: string }>;
  kv?: Array<{ binding: string; title: string; id: string }>;
}

/**
 * Deduplicate binding requirements and refuse any binding name declared with
 * two different types (one name, one binding, as production deploys require).
 */
function deduplicateBindings(requirements: readonly BindingRequirement[]): BindingRequirement[] {
  const declared = new Map<string, string>();
  const unique: BindingRequirement[] = [];
  for (const req of requirements) {
    const earlier = declared.get(req.bindingName);
    if (earlier === undefined) {
      declared.set(req.bindingName, req.type);
      unique.push(req);
    } else if (earlier !== req.type) {
      throw new Error(
        `${req.bindingName} is declared as both ${earlier} and ${req.type}. Give each binding its own name.`,
      );
    }
  }
  return unique;
}

/**
 * Validate binding requirements for an anonymous sandbox before provisioning
 * any Cloudflare resources. Refuses `worker_loader`, conflicting binding names,
 * and resource counts above the anonymous sandbox caps.
 */
export function validateSandboxBindings(requirements: readonly BindingRequirement[]): void {
  for (const req of requirements) {
    if (req.type === "worker_loader") {
      throw new Error(
        "worker_loader binding is not allowed in anonymous sandboxes. Run `creek login` to deploy Dynamic Workers.",
      );
    }
  }

  const unique = deduplicateBindings(requirements);

  // Count distinct provisioned resources per type, accounting for alias pairs
  // (DATABASE+DB share one D1; CACHE+KV share one KV).
  const seenByName = new Map<string, string>();
  let d1 = 0;
  let r2 = 0;
  let kv = 0;

  for (const req of unique) {
    if (req.type !== "d1" && req.type !== "r2" && req.type !== "kv") continue;
    const partner = aliasPartner(req.bindingName, req.type);
    const partnerType = partner ? seenByName.get(partner) : undefined;
    seenByName.set(req.bindingName, req.type);
    if (partnerType === req.type) continue;

    if (req.type === "d1") d1++;
    else if (req.type === "r2") r2++;
    else if (req.type === "kv") kv++;
  }

  if (d1 > MAX_SANDBOX_D1) {
    throw new Error(
      `Anonymous sandboxes allow at most ${MAX_SANDBOX_D1} D1 database (requested ${d1}). Run \`creek login\` for more.`,
    );
  }
  if (r2 > MAX_SANDBOX_R2) {
    throw new Error(
      `Anonymous sandboxes allow at most ${MAX_SANDBOX_R2} R2 bucket (requested ${r2}). Run \`creek login\` for more.`,
    );
  }
  if (kv > MAX_SANDBOX_KV) {
    throw new Error(
      `Anonymous sandboxes allow at most ${MAX_SANDBOX_KV} KV namespace (requested ${kv}). Run \`creek login\` for more.`,
    );
  }
  const total = d1 + r2 + kv;
  if (total > MAX_SANDBOX_RESOURCES) {
    throw new Error(
      `Anonymous sandboxes allow at most ${MAX_SANDBOX_RESOURCES} provisioned resources (requested ${total}). Run \`creek login\` for more.`,
    );
  }
}

/**
 * Provision every D1 / R2 / KV binding declared in the bundle.
 * Returns the deploy-time `WfPBinding[]` for the CF Workers API
 * alongside a `ProvisionedResources` record for later cleanup.
 */
export async function provisionSandboxResources(
  env: Env,
  sandboxId: string,
  requirements: readonly BindingRequirement[],
): Promise<{ bindings: WfPBinding[]; provisioned: ProvisionedResources }> {
  validateSandboxBindings(requirements);

  const bindings: WfPBinding[] = [];
  const provisioned: ProvisionedResources = {};
  const unique = deduplicateBindings(requirements);

  // D1 / KV id provisioned under each binding name so far, with its type:
  // a partner of another type (a KV named DB beside a D1 DATABASE) is not
  // shared.
  const idByName = new Map<string, { type: string; id: string }>();

  for (const req of unique) {
    const name = `sbox-${sandboxId}-${req.bindingName.toLowerCase()}`;
    // DATABASE and DB (CACHE and KV) declared together share one resource,
    // as in production, so the app and migrations see the same database.
    // Cleanup is unaffected — the second name adds a binding, not a resource.
    const partner = aliasPartner(req.bindingName, req.type);
    const shared = partner ? idByName.get(partner) : undefined;
    const sharedId = shared?.type === req.type ? shared.id : undefined;
    if (sharedId) {
      bindings.push(
        req.type === "d1"
          ? { type: "d1", name: req.bindingName, id: sharedId }
          : { type: "kv_namespace", name: req.bindingName, namespace_id: sharedId },
      );
      idByName.set(req.bindingName, { type: req.type, id: sharedId });
      continue;
    }
    switch (req.type) {
      case "d1": {
        const id = await createD1Database(env, name);
        idByName.set(req.bindingName, { type: req.type, id });
        bindings.push({
          type: "d1",
          name: req.bindingName,
          id,
        });
        (provisioned.d1 ??= []).push({ binding: req.bindingName, name, id });
        break;
      }
      case "r2": {
        await createR2Bucket(env, name);
        bindings.push({
          type: "r2_bucket",
          name: req.bindingName,
          bucket_name: name,
        });
        (provisioned.r2 ??= []).push({ binding: req.bindingName, name });
        break;
      }
      case "kv": {
        const id = await createKVNamespace(env, name);
        idByName.set(req.bindingName, { type: req.type, id });
        bindings.push({
          type: "kv_namespace",
          name: req.bindingName,
          namespace_id: id,
        });
        (provisioned.kv ??= []).push({
          binding: req.bindingName,
          title: name,
          id,
        });
        break;
      }
      // Declare-only bindings — no resource to provision, just include
      // in the deploy metadata so `env.IMAGES` etc. are defined when the
      // Worker boots. Account-level CF features (e.g. CF Images) require
      // the appropriate plan; the deploy will fail at the CF API layer if
      // the account lacks the entitlement.
      case "images": {
        bindings.push({ type: "images", name: req.bindingName });
        break;
      }
      // Other binding types (ai, analytics_engine, durable_object, etc.)
      // aren't provisioned per-sandbox today. Silently skip so deploys
      // with those bindings still succeed with the provisionable subset.
      default:
        break;
    }
  }

  // The deprecated aliases production binds (DB for DATABASE, KV for CACHE),
  // pointing at the same sandbox resource: a Worker that reads env.DB must
  // behave the same in the preview as in production (#61). Cleanup is
  // unaffected — an alias adds a binding, not a resource.
  bindings.push(...deprecatedAliasBindings(bindings));

  return { bindings, provisioned };
}

/**
 * The provisioned D1 a sandbox's migrations go to: DATABASE, else DB, as
 * production deploys choose, else the first D1 (production refuses a choice
 * among several unnamed D1s; a sandbox keeps its earlier fallback). A name
 * sharing its partner's database has no record of its own, so DB declared
 * beside DATABASE is found as DATABASE.
 */
export function migrationDatabase(
  provisioned: ProvisionedResources,
): { binding: string; name: string; id: string } | undefined {
  const d1 = provisioned.d1 ?? [];
  return d1.find((d) => d.binding === "DATABASE") ?? d1.find((d) => d.binding === "DB") ?? d1[0];
}
