/**
 * How Creek runs a project's `scheduled()` handler.
 *
 * Cloudflare cron triggers never fire for a script in a Workers for Platforms
 * namespace (upload metadata has no triggers field; the schedules API cannot
 * see namespaced scripts — verified 2026-11-28), and dispatch can only call a
 * user script's `fetch`. So Creek fires cron itself: dispatch-worker's own
 * cron calls the production deployment's script through the dispatch binding,
 * with `props` saying which schedule fired, and the deployment's main module is
 * wrapped in an entry that turns that call into the `scheduled()` the project
 * wrote.
 *
 * `props` is set only by the dispatcher (a visitor's request through
 * dispatch-worker carries none), so a request cannot pose as a cron run.
 */

/** The `ctx.props` key dispatch-worker sets on a cron call. */
export const CREEK_PROPS_KEY = "__creek";

export interface ScheduledProps {
  event: "scheduled";
  cron: string;
  scheduledTime: number;
}

/** The `props` dispatch-worker passes to fire `cron` for `scheduledTime`. */
export function scheduledProps(cron: string, scheduledTime: number): Record<string, unknown> {
  const props: ScheduledProps = { event: "scheduled", cron, scheduledTime };
  return { [CREEK_PROPS_KEY]: props };
}

/**
 * The entry's preferred file name. A project's own module can take it, so the
 * name a deploy uses comes from {@link scheduledEntryModuleName}.
 */
export const SCHEDULED_ENTRY_MODULE = "__creek_entry.mjs";

/**
 * A module name for the entry that no uploaded server file uses: two parts of
 * one upload cannot share a name, and the entry must not shadow the module it
 * wraps.
 */
export function scheduledEntryModuleName(serverFileNames: readonly string[]): string {
  const taken = new Set(serverFileNames.map((name) => name.replace(/^\.?\//, "")));
  if (!taken.has(SCHEDULED_ENTRY_MODULE)) return SCHEDULED_ENTRY_MODULE;
  for (let n = 2; ; n++) {
    const name = `__creek_entry_${n}.mjs`;
    if (!taken.has(name)) return name;
  }
}

/**
 * Whether a deployment with this main module can be wrapped: an ES module.
 * (A CommonJS or service-worker main has no default export to wrap.)
 */
export function canWrapScheduled(mainModule: string): boolean {
  return /\.m?js$/.test(mainModule);
}

/**
 * Source of the entry module that wraps `mainModule`.
 *
 * Everything the main module exports is re-exported (Durable Object classes,
 * named entrypoints). Its default export keeps every handler it has; only
 * `fetch` is wrapped: a call whose props carry a scheduled event runs the
 * project's `scheduled()` and answers 204 (500 with the error when it throws,
 * 501 when there is no handler), and every other request goes to the project's
 * own `fetch` unchanged. Both default-export shapes are handled: a handler
 * object (`fetch(request, env, ctx)`) and a `WorkerEntrypoint` class.
 *
 * The answer waits for the work `scheduled()` handed to `ctx.waitUntil`, and
 * is 500 when that work fails. A real cron invocation keeps running its
 * waitUntil work; after an HTTP response only a short grace period remains,
 * so answering first would cut longer jobs off and report them as run.
 */
export function scheduledEntrySource(mainModule: string): string {
  const specifier = JSON.stringify(`./${mainModule.replace(/^\.?\//, "")}`);
  return `import * as mod from ${specifier};
export * from ${specifier};

const target = mod.default;
const KEY = ${JSON.stringify(CREEK_PROPS_KEY)};
const HANDLERS = ["scheduled", "queue", "email", "tail", "tailStream", "trace"];

function scheduledEvent(props) {
  const event = props && props[KEY];
  return event && event.event === "scheduled" ? event : null;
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

async function runScheduled(run, event, ctx) {
  const controller = {
    type: "scheduled",
    cron: event.cron,
    scheduledTime: event.scheduledTime,
    noRetry() {},
  };
  const pending = [];
  let failed = false;
  let failure;
  try {
    await run(controller, trackingContext(ctx, pending));
  } catch (err) {
    failed = true;
    failure = err;
  }
  // Answer only once every piece of waitUntil work has settled, failed or
  // not: the answer ends the invocation, and work can hand on more work.
  while (pending.length > 0) {
    for (const result of await Promise.allSettled(pending.splice(0))) {
      if (result.status === "rejected" && !failed) {
        failed = true;
        failure = result.reason;
      }
    }
  }
  if (failed) {
    const message = failure && failure.stack ? failure.stack : String(failure);
    return new Response(message, { status: 500 });
  }
  return new Response(null, { status: 204 });
}

function noScheduledHandler() {
  return new Response("This deployment has no scheduled() handler", { status: 501 });
}

let entry = target;
if (typeof target === "function") {
  entry = class extends target {
    fetch(request) {
      const event = scheduledEvent(this.ctx && this.ctx.props);
      if (event) {
        if (typeof super.scheduled !== "function") return noScheduledHandler();
        // An entrypoint reads its context from this.ctx: swap in the tracking
        // one for the call. An instance serves one invocation, so nothing
        // else sees the swap.
        const original = this.ctx;
        return runScheduled((controller, tracked) => {
          this.ctx = tracked;
          return super.scheduled(controller);
        }, event, original).finally(() => {
          this.ctx = original;
        });
      }
      return super.fetch(request);
    }
  };
} else if (target && typeof target === "object") {
  entry = {
    fetch(request, env, ctx) {
      const event = scheduledEvent(ctx && ctx.props);
      if (event) {
        if (typeof target.scheduled !== "function") return noScheduledHandler();
        return runScheduled(
          (controller, tracked) => target.scheduled(controller, env, tracked),
          event,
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
