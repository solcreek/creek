import { existsSync, readFileSync } from "node:fs";
import { join, basename } from "node:path";
import type { Framework } from "../types/index.js";
import { BINDING_NAMES, type ResourceRequirements } from "../bindings/index.js";
import { detectFramework, getDefaultBuildOutput, vinextBuildScript } from "../framework/index.js";
import { parseConfig, detectTarget, validateTargetDrivers, type DeployTarget } from "./index.js";
import { parseWranglerConfig, type WranglerConfig, type WranglerFormat } from "./wrangler.js";

// --- Types ---

export type BindingType = "d1" | "r2" | "kv" | "ai" | "durable_object" | "analytics_engine";

export interface BindingDeclaration {
  type: BindingType;
  name: string;
}

export type ConfigSource =
  | "creek.toml"
  | "wrangler.jsonc"
  | "wrangler.json"
  | "wrangler.toml"
  | "package.json"
  | "index.html";

export interface ResolvedConfig {
  source: ConfigSource;
  projectName: string;
  /** Deploy target: "cf" (CF Workers) or "creekd" (VPS). */
  target: DeployTarget;
  framework: Framework | null;
  buildCommand: string;
  buildOutput: string;
  workerEntry: string | null;
  /**
   * `[build] run_worker_first`: run the worker before static assets (true, or
   * route patterns). Only applies to a user-declared worker.
   */
  runWorkerFirst?: boolean | string[] | null;
  bindings: BindingDeclaration[];
  unsupportedBindings: { type: string; name: string }[];
  vars: Record<string, string>;
  compatibilityDate: string | null;
  compatibilityFlags: string[];
  /** Cron trigger schedules (e.g., ["0 0 * * *"]) */
  cron: string[];
  /** Whether this project uses a Queue (consumer + producer) */
  queue: boolean;
  /** Release command to run before traffic swap (e.g., db:migrate) */
  releaseCommand: string | null;
  /** Release command timeout in seconds */
  releaseTimeout: number;
  /** `[release] migrations`: apply pending migrations during a production deploy */
  releaseMigrations: boolean;
}

/** Binding requirements sent to the control plane (new API path) */
export interface BindingRequirement {
  type: "d1" | "r2" | "kv" | "ai";
  bindingName: string;
}

// --- Detection chain ---

const WRANGLER_FILES: { file: string; format: WranglerFormat; source: ConfigSource }[] = [
  { file: "wrangler.jsonc", format: "jsonc", source: "wrangler.jsonc" },
  { file: "wrangler.json", format: "json", source: "wrangler.json" },
  { file: "wrangler.toml", format: "toml", source: "wrangler.toml" },
];

/**
 * Auto-detect project config from the working directory.
 *
 * Detection chain (first match wins):
 *   1. creek.toml
 *   2. wrangler.jsonc → wrangler.json → wrangler.toml
 *   3. package.json (framework detection)
 *   4. index.html (static site)
 *
 * Throws ConfigNotFoundError if nothing is detected.
 */
export function resolveConfig(cwd: string): ResolvedConfig {
  // 1. creek.toml
  const creekPath = join(cwd, "creek.toml");
  if (existsSync(creekPath)) {
    return fromCreekConfig(readFileSync(creekPath, "utf-8"), cwd);
  }

  // 2. wrangler.*
  for (const { file, format, source } of WRANGLER_FILES) {
    const path = join(cwd, file);
    if (existsSync(path)) {
      return fromWranglerConfig(readFileSync(path, "utf-8"), format, source, cwd);
    }
  }

  // 3. package.json
  const pkgPath = join(cwd, "package.json");
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
    const framework = detectFramework(pkg);
    if (framework) {
      return fromPackageJson(framework, cwd);
    }
  }

  // 4. index.html
  if (existsSync(join(cwd, "index.html")) || existsSync(join(cwd, "public/index.html"))) {
    return fromStaticSite(cwd);
  }

  throw new ConfigNotFoundError(cwd);
}

// --- Converters ---

function fromCreekConfig(toml: string, cwd: string): ResolvedConfig {
  const config = parseConfig(toml);
  validateTargetDrivers(config);

  const target = detectTarget(config);
  const bindings: BindingDeclaration[] = [];

  if (target === "cf") {
    // CF path: v1 boolean resources OR v2 sqlite→D1 mapping
    const useDb = config.resources.database || config.database?.driver === "sqlite";
    const useStorage = config.resources.storage || config.storage?.driver === "s3";
    const useCache = config.resources.cache || config.cache?.driver === "sqlite";

    if (useDb) bindings.push({ type: "d1", name: BINDING_NAMES.d1 });
    if (useStorage) bindings.push({ type: "r2", name: BINDING_NAMES.r2 });
    if (useCache) bindings.push({ type: "kv", name: BINDING_NAMES.kv });
    if (config.resources.ai) bindings.push({ type: "ai", name: BINDING_NAMES.ai });
  }
  // creekd path: no CF bindings — env vars injected by creekd at runtime

  return {
    source: "creek.toml",
    projectName: config.project.name,
    target,
    framework: config.project.framework ?? null,
    buildCommand: config.build.command,
    buildOutput: config.build.output,
    workerEntry: config.build.worker ?? null,
    runWorkerFirst: config.build.run_worker_first ?? null,
    bindings,
    unsupportedBindings: [],
    vars: {},
    compatibilityDate: null,
    compatibilityFlags: [],
    cron: config.triggers.cron,
    queue: config.triggers.queue,
    releaseCommand: config.release?.command ?? null,
    releaseTimeout: config.release?.timeout ?? 60,
    releaseMigrations: config.release?.migrations ?? false,
  };
}

function fromWranglerConfig(
  content: string,
  format: WranglerFormat,
  source: ConfigSource,
  cwd: string,
): ResolvedConfig {
  const wrangler = parseWranglerConfig(content, format);
  const bindings: BindingDeclaration[] = [];
  const unsupportedBindings: { type: string; name: string }[] = [];

  // D1 — bind every declared database (each has its own binding name)
  for (const d of wrangler.d1_databases ?? []) {
    bindings.push({ type: "d1", name: d.binding });
  }

  // KV
  for (const k of wrangler.kv_namespaces ?? []) {
    bindings.push({ type: "kv", name: k.binding });
  }

  // R2
  for (const b of wrangler.r2_buckets ?? []) {
    bindings.push({ type: "r2", name: b.binding });
  }

  // AI
  if (wrangler.ai) {
    const aiBindingName =
      typeof wrangler.ai === "object" && wrangler.ai.binding
        ? wrangler.ai.binding
        : BINDING_NAMES.ai;
    bindings.push({ type: "ai", name: aiBindingName });
  }

  // Analytics Engine
  if (wrangler.analytics_engine_datasets?.length) {
    for (const ae of wrangler.analytics_engine_datasets) {
      unsupportedBindings.push({ type: "analytics_engine", name: ae.binding });
    }
  }

  // Durable Objects
  if (wrangler.durable_objects?.bindings?.length) {
    for (const d of wrangler.durable_objects.bindings) {
      unsupportedBindings.push({ type: "durable_object", name: d.name });
    }
  }

  // Unsupported
  if (wrangler.vectorize) unsupportedBindings.push({ type: "vectorize", name: "vectorize" });
  if (wrangler.hyperdrive) unsupportedBindings.push({ type: "hyperdrive", name: "hyperdrive" });

  // Try to detect framework from package.json even for wrangler projects
  let framework: Framework | null = null;
  const pkgPath = join(cwd, "package.json");
  if (existsSync(pkgPath)) {
    try {
      framework = detectFramework(JSON.parse(readFileSync(pkgPath, "utf-8")));
    } catch {
      // Ignore
    }
  }

  const dirName = basename(cwd)
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-");
  const isPureWorker = !!wrangler.main && !framework;

  return {
    source,
    projectName: wrangler.name ?? dirName,
    target: "cf",
    framework,
    // Pure Worker: no traditional build step — entry IS the app
    buildCommand: isPureWorker ? "" : defaultBuildCommand(framework, cwd),
    buildOutput: framework ? getDefaultBuildOutput(framework, cwd) : isPureWorker ? "." : "dist",
    workerEntry: wrangler.main ?? null,
    bindings,
    unsupportedBindings,
    vars: wrangler.vars ?? {},
    compatibilityDate: wrangler.compatibility_date ?? null,
    compatibilityFlags: wrangler.compatibility_flags ?? [],
    cron: wrangler.triggers?.crons ?? [],
    queue: !!wrangler.queues,
    releaseCommand: null,
    releaseTimeout: 60,
    releaseMigrations: false,
  };
}

function fromPackageJson(framework: Framework, cwd: string): ResolvedConfig {
  const dirName = basename(cwd)
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-");

  // Prefer package.json name as project slug (strip scope prefix)
  let projectName = dirName;
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf-8"));
    if (pkg.name && typeof pkg.name === "string") {
      projectName = pkg.name
        .replace(/^@[^/]+\//, "")
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, "-");
    }
  } catch {}

  return {
    source: "package.json",
    projectName,
    target: "cf",
    framework,
    buildCommand: defaultBuildCommand(framework, cwd),
    buildOutput: getDefaultBuildOutput(framework, cwd),
    workerEntry: null,
    bindings: [],
    unsupportedBindings: [],
    vars: {},
    compatibilityDate: null,
    compatibilityFlags: [],
    cron: [],
    queue: false,
    releaseCommand: null,
    releaseTimeout: 60,
    releaseMigrations: false,
  };
}

function fromStaticSite(cwd: string): ResolvedConfig {
  const dirName = basename(cwd)
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-");
  const hasPublicDir = existsSync(join(cwd, "public/index.html"));

  return {
    source: "index.html",
    projectName: dirName,
    target: "cf",
    framework: null,
    buildCommand: "",
    buildOutput: hasPublicDir ? "public" : ".",
    workerEntry: null,
    bindings: [],
    unsupportedBindings: [],
    vars: {},
    compatibilityDate: null,
    compatibilityFlags: [],
    cron: [],
    queue: false,
    releaseCommand: null,
    releaseTimeout: 60,
    releaseMigrations: false,
  };
}

// --- Utilities ---

/**
 * The build command for a project with no explicit one. vinext projects
 * migrated with `vinext init` keep `build` for Next.js and build vinext with
 * `build:vinext`.
 */
function defaultBuildCommand(framework: Framework | null, cwd: string): string {
  if (framework === "vinext") {
    try {
      const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf-8"));
      return `npm run ${vinextBuildScript(pkg)}`;
    } catch {}
  }
  return "npm run build";
}

/**
 * Human-readable one-liner for CLI output.
 * Example: "wrangler.jsonc (Hono + D1 + KV)" or "package.json (React Router)"
 */
export function formatDetectionSummary(config: ResolvedConfig): string {
  const parts: string[] = [];

  if (config.framework) {
    const frameworkNames: Record<string, string> = {
      nextjs: "Next.js",
      vinext: "vinext",
      "tanstack-start": "TanStack Start",
      "react-router": "React Router",
      "vite-react": "Vite + React",
      "vite-vue": "Vite + Vue",
      "vite-svelte": "Vite + Svelte",
      "vite-solid": "Vite + Solid",
      sveltekit: "SvelteKit",
      solidstart: "SolidStart",
      nuxt: "Nuxt",
    };
    parts.push(frameworkNames[config.framework] ?? config.framework);
  }

  const resourceTypes = config.bindings
    .filter((b) => ["d1", "r2", "kv", "ai"].includes(b.type))
    .map((b) => b.type.toUpperCase());

  parts.push(...resourceTypes);

  if (config.cron.length > 0) {
    parts.push(`${config.cron.length} cron`);
  }

  if (config.queue) {
    parts.push("queue");
  }

  if (config.source === "index.html") {
    parts.push("static site");
  }

  const detail = parts.length > 0 ? ` (${parts.join(" + ")})` : "";
  return `${config.source}${detail}`;
}

/**
 * Convert ResolvedConfig to legacy ResourceRequirements (boolean flags).
 * For backward compatibility with existing control plane API.
 */
export function resolvedConfigToResources(config: ResolvedConfig): ResourceRequirements {
  return {
    d1: config.bindings.some((b) => b.type === "d1"),
    r2: config.bindings.some((b) => b.type === "r2"),
    kv: config.bindings.some((b) => b.type === "kv"),
    ai: config.bindings.some((b) => b.type === "ai"),
  };
}

/**
 * Convert ResolvedConfig to BindingRequirements (with user-defined names).
 * For the new control plane API path.
 */
export function resolvedConfigToBindingRequirements(config: ResolvedConfig): BindingRequirement[] {
  return config.bindings
    .filter((b): b is BindingDeclaration & { type: "d1" | "r2" | "kv" | "ai" } =>
      ["d1", "r2", "kv", "ai"].includes(b.type),
    )
    .map((b) => ({ type: b.type, bindingName: b.name }));
}

// --- Errors ---

export class ConfigNotFoundError extends Error {
  constructor(cwd: string) {
    super(
      `No project config found in ${cwd}. Creek looks for: creek.toml, wrangler.jsonc/json/toml, package.json, or index.html.`,
    );
    this.name = "ConfigNotFoundError";
  }
}
