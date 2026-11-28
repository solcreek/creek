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

/** File name of the wrapping entry; the double underscore keeps it off user paths. */
export const SCHEDULED_ENTRY_MODULE = "__creek_entry.mjs";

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

async function runScheduled(run, event) {
  const controller = {
    type: "scheduled",
    cron: event.cron,
    scheduledTime: event.scheduledTime,
    noRetry() {},
  };
  try {
    await run(controller);
    return new Response(null, { status: 204 });
  } catch (err) {
    const message = err && err.stack ? err.stack : String(err);
    return new Response(message, { status: 500 });
  }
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
        return runScheduled((controller) => super.scheduled(controller), event);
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
        return runScheduled((controller) => target.scheduled(controller, env, ctx), event);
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
