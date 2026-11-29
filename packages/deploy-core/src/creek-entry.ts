/**
 * How Creek runs a project's `scheduled()` and `queue()` handlers.
 *
 * Neither reaches a script in a Workers for Platforms namespace on its own:
 * Cloudflare never fires cron triggers for one (upload metadata has no
 * triggers field; the schedules API cannot see namespaced scripts), and the
 * Queues API cannot register one as a consumer (verified 2026-11-28). Dispatch
 * can only call a user script's `fetch`. So Creek delivers both events itself:
 *
 * - cron: dispatch-worker's own cron calls the production deployment's script
 *   through the dispatch binding, with `props` naming the schedule.
 * - queue: dispatch-worker is the consumer of every project queue; it sends
 *   each batch the same way, the messages in the request body.
 *
 * The deployment's main module is wrapped in an entry that turns such a call
 * into the `scheduled()` or `queue()` the project wrote. `props` is set only by
 * the dispatcher (a visitor's request through dispatch-worker carries none),
 * so a request cannot pose as either event.
 *
 * Production's `deployment.scheduledEntry` column (migration 0018) records
 * that a deployment carries this entry: 1, or 2 when it was deployed with the
 * project's queue. Its name predates queue support.
 */

/** The `ctx.props` key dispatch-worker sets on a cron or queue call. */
export const CREEK_PROPS_KEY = "__creek";

export interface ScheduledProps {
  event: "scheduled";
  cron: string;
  scheduledTime: number;
}

export interface QueueProps {
  event: "queue";
  /** The queue's name, as Cloudflare reports it in `batch.queue`. */
  queue: string;
}

/** The `props` dispatch-worker passes to fire `cron` for `scheduledTime`. */
export function scheduledProps(cron: string, scheduledTime: number): Record<string, unknown> {
  const props: ScheduledProps = { event: "scheduled", cron, scheduledTime };
  return { [CREEK_PROPS_KEY]: props };
}

/** The `props` dispatch-worker passes to deliver a batch of `queue`. */
export function queueProps(queue: string): Record<string, unknown> {
  const props: QueueProps = { event: "queue", queue };
  return { [CREEK_PROPS_KEY]: props };
}

/**
 * A queue message as it travels to the entry, in the request body. Bodies go
 * as JSON, so a body must be JSON-serializable: binary bodies (ArrayBuffer,
 * typed arrays) are carried as base64 and arrive as an ArrayBuffer; a Date
 * arrives as its ISO string; Map, Set, BigInt, class instances, non-finite
 * numbers and binary nested inside a body cannot travel.
 */
export interface QueueWireMessage {
  id: string;
  /** Milliseconds since the epoch. */
  timestamp: number;
  attempts: number;
  /**
   * "base64": the body was binary and `body` is its bytes in base64. Kept
   * beside the body, not in it, so no JSON body can be mistaken for bytes.
   */
  encoding?: "base64";
  body: unknown;
}

/** What the entry decided for one message; dispatch-worker applies it. */
export interface QueueMessageResult {
  id: string;
  action: "ack" | "retry";
  delaySeconds?: number;
}

/**
 * Header on the entry's queue answer. The cron-only entry of earlier
 * deployments passes a queue call to the project's own fetch, whose 200 must
 * not be taken for an answer.
 */
export const QUEUE_ANSWER_HEADER = "creek-queue-answer";

/** The entry's answer to a queue call (HTTP 200). */
export interface QueueCallResult {
  results: QueueMessageResult[];
  /** The handler's error, when it threw or its waitUntil work failed. */
  error: string | null;
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

// JSON.stringify turns a Map, Set, RegExp, Error or nested binary into {} (or
// index keys) and NaN into null without complaint: the body would arrive with
// its data gone. Only what JSON carries as it is may travel.
function onlyJson(_key: string, value: unknown): unknown {
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new TypeError(`${value} cannot travel as JSON`);
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      const name = (proto && proto.constructor && proto.constructor.name) || "non-plain object";
      throw new TypeError(`a ${name} cannot travel as JSON`);
    }
  }
  return value;
}

/**
 * A message ready for the wire; throws when its body cannot be sent as JSON
 * unchanged (BigInt, Map, Set, a class instance or binary nested inside it).
 */
export function queueWireMessage(message: {
  id: string;
  timestamp: Date;
  attempts: number;
  body: unknown;
}): QueueWireMessage {
  const wire: QueueWireMessage = {
    id: message.id,
    timestamp: message.timestamp.getTime(),
    attempts: message.attempts,
    body: message.body,
  };
  const body = message.body;
  if (body instanceof ArrayBuffer) {
    wire.encoding = "base64";
    wire.body = base64(new Uint8Array(body));
  } else if (ArrayBuffer.isView(body)) {
    wire.encoding = "base64";
    wire.body = base64(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  } else {
    // Fail here, per message, rather than for the whole batch.
    JSON.stringify(body, onlyJson);
  }
  return wire;
}

/**
 * The entry's preferred file name. A project's own module can take it, so the
 * name a deploy uses comes from {@link creekEntryModuleName}.
 */
export const CREEK_ENTRY_MODULE = "__creek_entry.mjs";

/**
 * A module name for the entry that no uploaded server file uses: two parts of
 * one upload cannot share a name, and the entry must not shadow the module it
 * wraps.
 */
export function creekEntryModuleName(serverFileNames: readonly string[]): string {
  const taken = new Set(serverFileNames.map((name) => name.replace(/^\.?\//, "")));
  if (!taken.has(CREEK_ENTRY_MODULE)) return CREEK_ENTRY_MODULE;
  for (let n = 2; ; n++) {
    const name = `__creek_entry_${n}.mjs`;
    if (!taken.has(name)) return name;
  }
}

/**
 * Whether a deployment with this main module can be wrapped: an ES module.
 * (A CommonJS or service-worker main has no default export to wrap.)
 */
export function canWrapEntry(mainModule: string): boolean {
  return /\.m?js$/.test(mainModule);
}

/**
 * Source of the entry module that wraps `mainModule`.
 *
 * Everything the main module exports is re-exported (Durable Object classes,
 * named entrypoints). Its default export keeps every handler it has; only
 * `fetch` is wrapped. A call whose props carry Creek's event runs the
 * project's handler:
 *
 * - scheduled: answers 204, or 500 with the error when it fails.
 * - queue: the batch comes in the request body ({@link QueueWireMessage}[]).
 *   The handler gets a MessageBatch whose `ack`, `retry`, `ackAll` and
 *   `retryAll` are recorded, the first call winning as on Cloudflare; the
 *   answer is a 200 {@link QueueCallResult} with one decision per message. As on Cloudflare, a message the handler did not
 *   decide is acked when the handler succeeds and retried when it fails.
 * - either, with no such handler: 501.
 *
 * Every other request goes to the project's own `fetch` unchanged. Both
 * default-export shapes are handled: a handler object (`fetch(request, env,
 * ctx)`) and a `WorkerEntrypoint` class.
 *
 * The answer waits for the work the handler handed to `ctx.waitUntil`, and
 * counts that work failing as the handler failing. A real cron or queue
 * invocation keeps running its waitUntil work; after an HTTP response only a
 * short grace period remains, so answering first would cut longer jobs off.
 */
export function creekEntrySource(mainModule: string): string {
  const specifier = JSON.stringify(`./${mainModule.replace(/^\.?\//, "")}`);
  return `import * as mod from ${specifier};
export * from ${specifier};

const target = mod.default;
const KEY = ${JSON.stringify(CREEK_PROPS_KEY)};
const ANSWER_HEADER = ${JSON.stringify(QUEUE_ANSWER_HEADER)};
const HANDLERS = ["scheduled", "queue", "email", "tail", "tailStream", "trace"];

function creekEvent(props) {
  const event = props && props[KEY];
  return event && (event.event === "scheduled" || event.event === "queue") ? event : null;
}

function errorText(err) {
  return err && err.stack ? err.stack : String(err);
}

// The invocation's context, except that waitUntil work is collected so the
// answer can wait for it.
function trackingContext(ctx, pending) {
  return new Proxy(ctx, {
    get(target, key) {
      if (key === "waitUntil") {
        return (promise) => {
          pending.push(Promise.resolve(promise));
        };
      }
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

// Run the handler, then wait until every piece of waitUntil work has settled,
// failed or not: the answer ends the invocation, and work can hand on more.
async function settle(run, ctx) {
  const pending = [];
  let failed = false;
  let failure;
  try {
    await run(trackingContext(ctx, pending));
  } catch (err) {
    failed = true;
    failure = err;
  }
  while (pending.length > 0) {
    for (const result of await Promise.allSettled(pending.splice(0))) {
      if (result.status === "rejected" && !failed) {
        failed = true;
        failure = result.reason;
      }
    }
  }
  return { failed, failure };
}

async function answerScheduled(call, event, ctx) {
  const controller = {
    type: "scheduled",
    cron: event.cron,
    scheduledTime: event.scheduledTime,
    noRetry() {},
  };
  const { failed, failure } = await settle((tracked) => call(controller, tracked), ctx);
  if (failed) return new Response(errorText(failure), { status: 500 });
  return new Response(null, { status: 204 });
}

function decodeBody(m) {
  if (m.encoding !== "base64") return m.body;
  const binary = atob(m.body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function decision(action, options) {
  const delaySeconds = options && options.delaySeconds;
  return typeof delaySeconds === "number" ? { action, delaySeconds } : { action };
}

async function answerQueue(call, event, request, ctx) {
  let wire;
  try {
    wire = (await request.json()).messages;
    if (!Array.isArray(wire)) throw new Error("no messages");
  } catch {
    return new Response("A Creek queue call carries its batch as JSON", { status: 400 });
  }
  const decided = new Map();
  let batchDecision = null;
  const messages = wire.map((m) => ({
    id: m.id,
    timestamp: new Date(m.timestamp),
    attempts: m.attempts,
    body: decodeBody(m),
    // As on Cloudflare (workerd's QueueMessage), the first decision wins: a
    // message's ack() or retry() is ignored once it or the batch is decided.
    ack() {
      if (!batchDecision && !decided.has(m.id)) decided.set(m.id, decision("ack"));
    },
    retry(options) {
      if (!batchDecision && !decided.has(m.id)) decided.set(m.id, decision("retry", options));
    },
  }));
  const batch = {
    queue: event.queue,
    messages,
    ackAll() {
      if (!batchDecision) batchDecision = decision("ack");
    },
    retryAll(options) {
      if (!batchDecision) batchDecision = decision("retry", options);
    },
  };
  const { failed, failure } = await settle((tracked) => call(batch, tracked), ctx);
  const fallback = decision(failed ? "retry" : "ack");
  const results = wire.map((m) => ({ id: m.id, ...(decided.get(m.id) || batchDecision || fallback) }));
  return Response.json(
    { results, error: failed ? errorText(failure) : null },
    { headers: { [ANSWER_HEADER]: "1" } },
  );
}

async function answer(event, handler, call, request, ctx) {
  if (typeof handler !== "function") {
    return new Response("This deployment has no " + event.event + "() handler", { status: 501 });
  }
  return event.event === "queue"
    ? answerQueue(call, event, request, ctx)
    : answerScheduled(call, event, ctx);
}

let entry = target;
if (typeof target === "function") {
  entry = class extends target {
    fetch(request) {
      const event = creekEvent(this.ctx && this.ctx.props);
      if (event) {
        const name = event.event;
        // An entrypoint reads its context from this.ctx: swap in the tracking
        // one for the call. An instance serves one invocation, so nothing
        // else sees the swap.
        const original = this.ctx;
        return answer(
          event,
          super[name],
          (arg, tracked) => {
            this.ctx = tracked;
            return super[name](arg);
          },
          request,
          original,
        ).finally(() => {
          this.ctx = original;
        });
      }
      return super.fetch(request);
    }
  };
} else if (target && typeof target === "object") {
  entry = {
    fetch(request, env, ctx) {
      const event = creekEvent(ctx && ctx.props);
      if (event) {
        const name = event.event;
        return answer(
          event,
          target[name],
          (arg, tracked) => target[name](arg, env, tracked),
          request,
          ctx,
        );
      }
      return target.fetch(request, env, ctx);
    },
  };
  for (const name of HANDLERS) {
    if (typeof target[name] === "function") entry[name] = (...args) => target[name](...args);
  }
}

export default entry;
`;
}
