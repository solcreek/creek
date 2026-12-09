import type { Env } from "../../types.js";

const SAFE_CF_RESOURCE_ID_RE = /^[a-zA-Z0-9._-]+$/;

/** Ensure a Cloudflare resource identifier is a safe single URL path segment. */
export function isSafeCfResourceId(id: string): boolean {
  return id.length > 0 && id !== "." && id !== ".." && SAFE_CF_RESOURCE_ID_RE.test(id);
}

// --- Internal CF API helper ---

async function cfApi(env: Env, method: string, path: string, body?: unknown): Promise<any> {
  const url = `https://api.cloudflare.com/client/v4${path}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
  };

  const init: RequestInit = { method, headers };

  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  const res = await fetch(url, init);
  const json = (await res.json()) as any;

  if (!json.success && json.errors?.length) {
    throw new Error(`CF API error: ${JSON.stringify(json.errors)}`);
  }

  return json.result;
}

// --- Custom Hostnames (CF for SaaS) ---

export interface CustomHostnameResult {
  id: string;
  hostname: string;
  status: string;
  ownership_verification: {
    type: string;
    name: string;
    value: string;
  } | null;
  ownership_verification_http: {
    http_url: string;
    http_body: string;
  } | null;
  ssl: {
    status: string;
    method: string;
    type: string;
    validation_records: unknown[] | null;
  };
}

export async function createCustomHostname(
  env: Env,
  hostname: string,
): Promise<CustomHostnameResult> {
  return cfApi(env, "POST", `/zones/${env.CLOUDFLARE_ZONE_ID}/custom_hostnames`, {
    hostname,
    ssl: { method: "http", type: "dv" },
  });
}

/** The custom hostname already registered for `hostname`, or null. */
export async function findCustomHostnameByName(
  env: Env,
  hostname: string,
): Promise<CustomHostnameResult | null> {
  const results = (await cfApi(
    env,
    "GET",
    `/zones/${env.CLOUDFLARE_ZONE_ID}/custom_hostnames?hostname=${encodeURIComponent(hostname)}`,
  )) as CustomHostnameResult[] | null;
  return results?.find((r) => r.hostname === hostname) ?? null;
}

export async function getCustomHostname(
  env: Env,
  customHostnameId: string,
): Promise<CustomHostnameResult> {
  return cfApi(env, "GET", `/zones/${env.CLOUDFLARE_ZONE_ID}/custom_hostnames/${customHostnameId}`);
}

export async function deleteCustomHostname(env: Env, customHostnameId: string): Promise<void> {
  await cfApi(
    env,
    "DELETE",
    `/zones/${env.CLOUDFLARE_ZONE_ID}/custom_hostnames/${customHostnameId}`,
  );
}

// --- Generic provision helpers ---

/**
 * Find an existing CF resource by type + name. Returns the CF resource
 * ID if found, null otherwise. Used for idempotent provisioning.
 */
export async function findExistingCFResource(
  env: Env,
  cfType: string,
  name: string,
): Promise<string | null> {
  switch (cfType) {
    case "d1":
      return getD1Database(env, name);
    case "r2":
      return (await getR2Bucket(env, name)) ? name : null;
    case "kv":
      return getKVNamespace(env, name);
    default:
      return null;
  }
}

/**
 * Create a new CF resource. Returns the CF resource ID.
 */
export async function provisionCFResource(env: Env, cfType: string, name: string): Promise<string> {
  switch (cfType) {
    case "d1":
      return createD1Database(env, name);
    case "r2": {
      await createR2Bucket(env, name);
      return name; // R2 bucket ID = its name
    }
    case "kv":
      return createKVNamespace(env, name);
    default:
      throw new Error(`Unknown CF resource type: ${cfType}`);
  }
}

// --- D1 ---

export async function createD1Database(env: Env, name: string): Promise<string> {
  const result = await cfApi(env, "POST", `/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/d1/database`, {
    name,
  });
  return result.uuid;
}

export async function getD1Database(env: Env, name: string): Promise<string | null> {
  try {
    const result = await cfApi(
      env,
      "GET",
      `/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/d1/database?name=${encodeURIComponent(name)}`,
    );
    const dbs = Array.isArray(result) ? result : [];
    const match = dbs.find((db: any) => db.name === name);
    return match?.uuid ?? null;
  } catch {
    return null;
  }
}

export async function deleteD1Database(env: Env, databaseId: string): Promise<void> {
  await cfApi(env, "DELETE", `/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/d1/database/${databaseId}`);
}

// --- R2 ---

export async function createR2Bucket(env: Env, name: string): Promise<void> {
  // R2 create bucket uses S3-compatible API via CF REST
  await cfApi(env, "POST", `/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/r2/buckets`, {
    name,
    locationHint: "apac",
  });
}

export async function getR2Bucket(env: Env, name: string): Promise<boolean> {
  try {
    await cfApi(env, "GET", `/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/r2/buckets/${name}`);
    return true;
  } catch {
    return false;
  }
}

export async function deleteR2Bucket(env: Env, name: string): Promise<void> {
  await cfApi(env, "DELETE", `/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/r2/buckets/${name}`);
}

// --- KV ---

export async function createKVNamespace(env: Env, name: string): Promise<string> {
  const result = await cfApi(
    env,
    "POST",
    `/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/storage/kv/namespaces`,
    { title: name },
  );
  return result.id;
}

export async function getKVNamespace(env: Env, name: string): Promise<string | null> {
  try {
    const result = await cfApi(
      env,
      "GET",
      `/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/storage/kv/namespaces?per_page=100`,
    );
    const namespaces = Array.isArray(result) ? result : [];
    const match = namespaces.find((ns: any) => ns.title === name);
    return match?.id ?? null;
  } catch {
    return null;
  }
}

export async function deleteKVNamespace(env: Env, namespaceId: string): Promise<void> {
  await cfApi(
    env,
    "DELETE",
    `/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/storage/kv/namespaces/${namespaceId}`,
  );
}

// --- Queues ---

export async function createQueue(env: Env, name: string): Promise<string> {
  const result = await cfApi(env, "POST", `/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/queues`, {
    queue_name: name,
  });
  return result.queue_id;
}

export async function getQueue(env: Env, name: string): Promise<string | null> {
  try {
    const result = await cfApi(
      env,
      "GET",
      `/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/queues?name=${encodeURIComponent(name)}`,
    );
    const queues = Array.isArray(result) ? result : [];
    const match = queues.find((q: any) => q.queue_name === name);
    return match?.queue_id ?? null;
  } catch {
    return null;
  }
}

export async function deleteQueue(env: Env, queueId: string): Promise<void> {
  await cfApi(env, "DELETE", `/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/queues/${queueId}`);
}

/**
 * Send a message to a queue.
 */
export async function sendQueueMessage(env: Env, queueId: string, body: unknown): Promise<void> {
  await cfApi(env, "POST", `/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/queues/${queueId}/messages`, {
    body: typeof body === "string" ? body : JSON.stringify(body),
    content_type: typeof body === "string" ? "text" : "json",
  });
}

/** The dispatch worker's script name when QUEUE_CONSUMER_SCRIPT is unset. */
export const DEFAULT_QUEUE_CONSUMER_SCRIPT = "creek-dispatch";

/**
 * Make the dispatch worker the consumer of a project queue, idempotently.
 *
 * The Queues API cannot register a script in a dispatch namespace (it answers
 * 10007, "This Worker does not exist", with or without a dispatch_namespace
 * field — verified 2026-11-28), so a project's own script can never consume.
 * The dispatch worker consumes instead and delivers each batch to the
 * project's production deployment. A queue has at most one consumer, so any
 * other is replaced. A consumer registered here survives `wrangler deploy` of
 * the dispatch worker (verified 2026-11-29).
 *
 * Returns whether a consumer was created (false: it was already in place).
 */
export async function ensureQueueConsumer(env: Env, queueId: string): Promise<boolean> {
  const script = env.QUEUE_CONSUMER_SCRIPT || DEFAULT_QUEUE_CONSUMER_SCRIPT;
  const path = `/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/queues/${queueId}/consumers`;
  const consumers = ((await cfApi(env, "GET", path)) ?? []) as Array<{
    consumer_id: string;
    type?: string;
    script?: string;
    script_name?: string;
  }>;
  let present = false;
  for (const consumer of consumers) {
    if (consumer.type === "worker" && (consumer.script ?? consumer.script_name) === script) {
      present = true;
    } else {
      await cfApi(env, "DELETE", `${path}/${consumer.consumer_id}`);
    }
  }
  if (present) return false;
  await cfApi(env, "POST", path, {
    type: "worker",
    script_name: script,
    settings: {
      batch_size: 10,
      max_retries: 3,
      max_wait_time_ms: 5000,
    },
  });
  return true;
}
