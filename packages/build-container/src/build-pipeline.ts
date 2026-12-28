/**
 * Creek Build Pipeline — runs inside a CF Container.
 *
 * clone → resolveConfig → install → build → collect → return StagedBundle-compatible output.
 * Uses @solcreek/sdk for all detection (no duplicated regex logic).
 */

import { execFileSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  readdirSync,
  rmSync,
  mkdirSync,
  statSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import {
  resolveConfig,
  resolvedConfigToResources,
  resolvedConfigToBindingRequirements,
  formatDetectionSummary,
  isSSRFramework,
  isPreBundledFramework,
  getSSRServerDir,
  getDefaultBuildOutput,
  collectServerFiles,
  detectAstroCloudflareBuild,
  detectVinextBuild,
  collectVinextServerFiles,
  vinextBuildScript,
  applyAssetsIgnore,
  isLocalConfigPath,
  ASSETS_IGNORE_FILE,
  resolveDeployHint,
  planDeploy,
  collectMigrations,
  type DeployHint,
  type MigrationBundle,
  type ResolvedConfig,
  type VinextBuild,
} from "@solcreek/sdk";

// --- Types ---

export interface BuildRequest {
  repoUrl: string;
  branch?: string;
  path?: string;
  templateData?: Record<string, unknown>;
}

/**
 * Structured build log line. One per phase boundary and on subprocess
 * output. Collected inside the container and shipped back to the
 * caller (remote-builder or control-plane) as part of BuildResult /
 * BuildError so whatever stores them (R2) has the full transcript.
 */
export interface BuildLogLine {
  ts: number;
  step:
    | "clone"
    | "detect"
    | "install"
    | "build"
    | "bundle"
    | "upload"
    | "provision"
    | "activate"
    | "cleanup";
  stream: "stdout" | "stderr" | "creek";
  level: "debug" | "info" | "warn" | "error" | "fatal";
  msg: string;
  code?: string;
}

export interface BuildResult {
  success: true;
  timing: Record<string, number>;
  logs: BuildLogLine[];
  config: {
    wranglerSource: string | null;
    workerEntry: string | null;
    framework: string | null;
    renderMode: string;
    summary: string;
  };
  install: { success: boolean; pm: string; stderr?: string } | null;
  build: { success: boolean; stderr?: string } | null;
  bundle: {
    manifest: {
      assets: string[];
      hasWorker: boolean;
      entrypoint: string | null;
      /** The uploaded server file to run as the worker's main module. */
      mainModule?: string;
      renderMode: string;
      runWorkerFirst?: boolean | string[];
    };
    assets: Record<string, string>;
    serverFiles: Record<string, string> | undefined;
    resources: { d1: boolean; r2: boolean; kv: boolean; ai: boolean };
    bindings: Array<{ type: string; bindingName: string }>;
    vars: Record<string, string>;
    compatibilityDate: string | undefined;
    compatibilityFlags: string[] | undefined;
    cron: string[] | undefined;
    queue: boolean | undefined;
    hint?: DeployHint;
    /** `[release] migrations`: applied by the deploy job before activation. */
    releaseMigrations?: boolean;
    migrations?: MigrationBundle[];
  };
}

export interface BuildError {
  error: string;
  message: string;
  timing?: Record<string, number>;
  logs?: BuildLogLine[];
}

// --- Main pipeline ---

export async function buildAndBundle(req: BuildRequest): Promise<BuildResult | BuildError> {
  const timing: Record<string, number> = {};
  const t = () => Date.now();
  let t0: number;

  // --- Build log collector ---
  //
  // One flat array we push to at each phase boundary + on captured
  // subprocess stderr when a step fails. Included in every return
  // path (success + error) so the control-plane / dashboard panel
  // always has context, especially for failures.
  const logs: BuildLogLine[] = [];
  const log = (
    step: BuildLogLine["step"],
    level: BuildLogLine["level"],
    msg: string,
    opts?: { stream?: BuildLogLine["stream"]; code?: string },
  ): void => {
    logs.push({
      ts: Date.now(),
      step,
      stream: opts?.stream ?? "creek",
      level,
      msg,
      ...(opts?.code ? { code: opts.code } : {}),
    });
  };

  // 1. Clone
  const buildId = Date.now().toString(36);
  const repoDir = `/tmp/build-${buildId}`;

  t0 = t();
  log("clone", "info", `cloning ${req.repoUrl}${req.branch ? `#${req.branch}` : ""}`);
  try {
    execFileSync(
      "git",
      [
        "clone",
        "--depth",
        "1",
        "--single-branch",
        ...(req.branch ? ["--branch", req.branch] : []),
        "--no-recurse-submodules",
        "--config",
        "core.hooksPath=/dev/null",
        req.repoUrl,
        repoDir,
      ],
      { stdio: "pipe", timeout: 60_000 },
    );
  } catch (err: any) {
    cleanup(repoDir);
    const stderr = err.stderr?.toString() || "";
    log("clone", "error", stderr.slice(0, 500), { stream: "stderr" });
    if (stderr.includes("not found"))
      return { error: "clone_failed", message: `Repository not found: ${req.repoUrl}`, logs };
    if (stderr.includes("Authentication"))
      return {
        error: "clone_failed",
        message: "Private repository — not supported for remote build",
        logs,
      };
    return { error: "clone_failed", message: stderr.slice(0, 500), logs };
  }
  timing.clone = t() - t0;
  log("clone", "info", `cloned in ${timing.clone}ms`);

  // Remove .git immediately (security + disk)
  rmSync(join(repoDir, ".git"), { recursive: true, force: true });

  const workDir = req.path ? join(repoDir, req.path) : repoDir;
  if (!existsSync(workDir)) {
    cleanup(repoDir);
    return { error: "subpath_not_found", message: `Subdirectory '${req.path}' not found`, logs };
  }

  try {
    // 2a. Apply template data (if provided)
    if (req.templateData) {
      await applyTemplateData(workDir, req.templateData);
    }

    // 2. Resolve config (SDK does all detection)
    let resolved: ResolvedConfig;
    try {
      resolved = resolveConfig(workDir);
    } catch {
      cleanup(repoDir);
      log("detect", "error", "no supported config found");
      return {
        error: "no_config",
        message: "No supported project found (creek.toml, wrangler.*, package.json, or index.html)",
        logs,
      };
    }

    const framework = resolved.framework;
    const isSSR = isSSRFramework(framework);
    const isWorker = !framework && !!resolved.workerEntry;
    const renderMode = isWorker ? "worker" : isSSR ? "ssr" : "spa";
    log(
      "detect",
      "info",
      `framework=${framework ?? "none"} renderMode=${renderMode} buildCmd=${resolved.buildCommand ?? "none"}`,
    );

    // 2b. Framework-aware post-deploy hints (admin URLs, warnings, etc.)
    // Pure metadata — no build or runtime side effects. Resolved from
    // the target's package.json deps so it works for any framework
    // whether or not we specialise the build for it.
    let deployHint: DeployHint | null = null;
    // The package.json script that builds the project. A project migrated
    // with `vinext init` keeps `build` for Next.js and builds vinext with
    // `build:vinext`.
    let buildScript = "build";
    const pkgPathForHint = join(workDir, "package.json");
    if (existsSync(pkgPathForHint)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPathForHint, "utf-8"));
        deployHint = resolveDeployHint(pkg);
        if (framework === "vinext") buildScript = vinextBuildScript(pkg);
      } catch {
        // ignore — malformed package.json isn't fatal for hint resolution
      }
    }

    // 3. Install dependencies
    let installResult: BuildResult["install"] = null;
    let pm = "npm";
    if (existsSync(join(workDir, "package.json"))) {
      pm = detectPM(workDir, repoDir);
      const cmds: Record<string, [string, string[]]> = {
        npm: ["npm", ["install", "--no-audit", "--no-fund"]],
        pnpm: ["pnpm", ["install"]],
        yarn: ["yarn", ["install"]],
      };
      const [cmd, args] = cmds[pm];

      log("install", "info", `${cmd} ${args.join(" ")}`);
      t0 = t();
      try {
        execFileSync(cmd, args, { cwd: workDir, stdio: "pipe", timeout: 180_000 });
        installResult = { success: true, pm };
      } catch (err: any) {
        installResult = {
          success: false,
          pm,
          stderr: (err.stderr?.toString() || "").slice(0, 2000),
        };
      }
      timing.install = t() - t0;

      // Fail fast on install errors — running the build afterwards
      // would silently "succeed" with an empty `dist/` and surface a
      // misleading "no output files" message much later in the pipeline.
      if (!installResult.success) {
        log("install", "error", installResult.stderr ?? "install failed", { stream: "stderr" });
        cleanup(repoDir);
        return {
          error: "install_failed",
          message: `${pm} install failed: ${installResult.stderr?.slice(0, 800) || "unknown error"}`,
          logs,
        };
      }
      log("install", "info", `installed in ${timing.install}ms`);
    }

    // 4. Build — use the detected package manager so pnpm-specific
    // features (catalog:, workspace protocols, custom hooks) resolve
    // correctly. `npm run build` worked by accident for most projects
    // because it only invokes scripts, but pnpm run uses the workspace
    // context when available.
    //
    // Workspace fast-path (pnpm monorepos with `workspace:*` deps):
    // if the target `package.json` pulls in internal workspace
    // packages, `pnpm install` only symlinks them — their source has
    // never been built, so `astro build` / `vite build` will fail to
    // resolve imports like `@emdash-cms/cloudflare` (no `dist/` to
    // read entries from). Use `pnpm --filter <pkg>... build` which
    // selects the target AND all of its workspace dependencies and
    // runs `build` in topological order. Scoped to pnpm because the
    // filter syntax is pnpm-specific.
    let buildResult: BuildResult["build"] = null;
    if (resolved.buildCommand) {
      const { useCascade, targetName } = detectWorkspaceCascade(workDir, pm);

      const steps = buildSteps(pm, useCascade ? targetName : null, buildScript);
      log("build", "info", steps.map((st) => [st.cmd, ...st.args].join(" ")).join(" && "));
      t0 = t();
      try {
        for (const st of steps) {
          execFileSync(st.cmd, st.args, {
            cwd: st.at === "repo" ? repoDir : workDir,
            stdio: "pipe",
            timeout: st.timeoutMs,
          });
        }
        buildResult = { success: true };
      } catch (err: any) {
        buildResult = { success: false, stderr: (err.stderr?.toString() || "").slice(0, 2000) };
      }
      timing.build = t() - t0;

      // Same reasoning as install: surface the real stderr instead of
      // the downstream "no output files" cover-up.
      if (!buildResult.success) {
        log("build", "error", buildResult.stderr ?? "build failed", { stream: "stderr" });
        cleanup(repoDir);
        const label = useCascade ? "workspace cascade build" : `${pm} run ${buildScript}`;
        return {
          error: useCascade ? "workspace_build_failed" : "build_failed",
          message: `${label} failed: ${buildResult.stderr?.slice(0, 800) || "unknown error"}`,
          logs,
        };
      }
      log("build", "info", `built in ${timing.build}ms`);
    }

    // 4c. Detect pre-bundled Astro + `@astrojs/cloudflare` adapter
    // output. Framework detection happens pre-install from
    // package.json, so `resolved.framework === "astro"` could be
    // either SSG (static `dist/`) or CF-adapter-SSR — we only know
    // which once we can see the build output. See the SDK helper
    // for the detection fingerprint.
    const astroCF = framework === "astro" ? detectAstroCloudflareBuild(workDir) : null;

    // 4d. vinext's Cloudflare Build Output: a complete worker (modules +
    // assets) that reads env.ASSETS, so it deploys in worker mode. Without
    // it there is nothing deployable — the legacy Wrangler setup writes no
    // Build Output.
    let vinext: VinextBuild | null = null;
    if (framework === "vinext") {
      const fail = (error: string, message: string): BuildError => {
        log("bundle", "error", message);
        cleanup(repoDir);
        return { error, message, logs };
      };
      try {
        vinext = detectVinextBuild(workDir);
      } catch (err) {
        return fail("invalid_build_output", (err as Error).message);
      }
      if (!vinext) {
        return fail(
          "build_output_missing",
          "vinext build output not found: .cloudflare/output/v0/workers/default/worker.config.json. " +
            "Creek deploys vinext's Cloudflare Build Output: set the project up with " +
            "`vinext init --platform=cloudflare` (the legacy Wrangler setup is not supported).",
        );
      }
      if (vinext.unsupportedBindings.length > 0) {
        return fail(
          "unsupported_bindings",
          `Creek can't provide these bindings from cloudflare.config.ts: ${vinext.unsupportedBindings
            .map((b) => `${b.name} (${b.type})`)
            .join(", ")}`,
        );
      }
    }

    // 5. Collect client assets
    let assets: Record<string, string> = {};
    let fileList: string[] = [];

    let assetsDir: string | null = vinext
      ? vinext.assetsDir
      : astroCF
        ? astroCF.assetsDir
        : resolved.buildOutput;
    // Worker code inside the assets dir, which must not be served as files.
    let workerPaths: string[] = [];

    if (isWorker && resolved.workerEntry) {
      const planned = planDeploy({
        framework,
        workerEntry: resolved.workerEntry,
        workerEntryExists: existsSync(join(workDir, resolved.workerEntry)),
        buildOutput: resolved.buildOutput,
        buildOutputExists: existsSync(join(workDir, resolved.buildOutput)),
        astroCF: null,
      });
      if (!planned.ok) {
        log("bundle", "error", planned.reason);
        cleanup(repoDir);
        return { error: "nothing_to_deploy", message: planned.reason, logs };
      }
      const { assets: plannedAssets, worker } = planned.plan;
      assetsDir = plannedAssets.dir;
      // A wrangler worker without a framework resolves its output to ".": the
      // project itself, whose source must not be published.
      if (assetsDir !== null && !relative(workDir, join(workDir, assetsDir))) {
        assetsDir = null;
        if (resolved.source === "creek.toml") {
          log(
            "bundle",
            "warn",
            "no static files published: [build].output is the project root; point it at the directory with the client files",
          );
        }
      }
      if (assetsDir !== null) {
        if (plannedAssets.excludeFile) workerPaths = [plannedAssets.excludeFile];
        if (plannedAssets.excludeFile || worker.strategy === "upload-asis") {
          try {
            workerPaths.push(
              ...workerModulesInside(
                join(workDir, resolved.workerEntry),
                join(workDir, assetsDir),
                workDir,
              ),
            );
          } catch (err: any) {
            const message = `could not read the modules of worker ${resolved.workerEntry}: ${(
              err.stderr?.toString() || String(err.message ?? err)
            ).slice(0, 800)}`;
            log("bundle", "error", message);
            cleanup(repoDir);
            return { error: "invalid_build_output", message, logs };
          }
        }
      }
    }

    if (assetsDir !== null) {
      const outputDir = join(workDir, assetsDir);
      if (existsSync(outputDir)) {
        const collected = collectAssetsBase64(outputDir);
        // Honour the assets dir's `.assetsignore`, as Wrangler does.
        const ignorePath = join(outputDir, ASSETS_IGNORE_FILE);
        const kept = applyAssetsIgnore(
          existsSync(ignorePath) ? readFileSync(ignorePath, "utf-8") : null,
          collected.assets,
          collected.fileList,
        );
        assets = kept.assets;
        fileList = kept.fileList;
        if (workerPaths.length > 0) {
          const hidden = new Set(workerPaths.flatMap((p) => [p, `${p}.map`]));
          for (const p of hidden) delete assets[p];
          fileList = fileList.filter((p) => !hidden.has(p));
        }
        if (isWorker) {
          log("bundle", "info", `publishing ${fileList.length} static file(s) from ${assetsDir}`);
        }
      }
    }

    // 6. Collect server files
    let serverFiles: Record<string, string> | undefined;

    if (vinext) {
      let collected: Record<string, Buffer>;
      try {
        collected = collectVinextServerFiles(workDir, vinext);
      } catch (err) {
        const message = (err as Error).message;
        log("bundle", "error", message);
        cleanup(repoDir);
        return { error: "invalid_build_output", message, logs };
      }
      serverFiles = Object.fromEntries(
        Object.entries(collected).map(([p, buf]) => [p, buf.toString("base64")]),
      );
    } else if (astroCF) {
      // Pre-bundled Astro CF adapter output: upload dist/server/ as worker modules.
      const serverDir = join(workDir, astroCF.serverDir);
      const collected = collectServerFiles(serverDir);
      serverFiles = Object.fromEntries(
        Object.entries(collected).map(([p, buf]) => [p, buf.toString("base64")]),
      );
    } else if (isSSR && framework && isPreBundledFramework(framework)) {
      // Pre-bundled SSR: upload entire server directory
      const serverDirRel = getSSRServerDir(framework);
      if (serverDirRel) {
        const serverDir = join(workDir, serverDirRel);
        if (existsSync(serverDir)) {
          const collected = collectServerFiles(serverDir);
          serverFiles = Object.fromEntries(
            Object.entries(collected).map(([p, buf]) => [p, buf.toString("base64")]),
          );
        }
      }
    } else if (isWorker && resolved.workerEntry) {
      // Pure Worker: esbuild bundle
      const entryPath = join(workDir, resolved.workerEntry);
      if (existsSync(entryPath)) {
        t0 = t();
        try {
          const outFile = join(workDir, "__creek_worker.mjs");
          execFileSync(
            "esbuild",
            [
              entryPath,
              "--bundle",
              "--format=esm",
              "--platform=neutral",
              "--target=es2022",
              `--outfile=${outFile}`,
              "--external:node:*",
              "--conditions=workerd,worker,import",
            ],
            { stdio: "pipe", timeout: 30_000 },
          );
          serverFiles = { "worker.js": readFileSync(outFile).toString("base64") };
          timing.bundle = t() - t0;
        } catch {
          // esbuild failed — try raw file
          if (existsSync(entryPath)) {
            serverFiles = { "worker.js": readFileSync(entryPath).toString("base64") };
          }
        }
      }
    }

    timing.total = Object.values(timing).reduce((a, b) => a + b, 0);

    // If the Astro CF adapter fired, upgrade the pre-build render mode
    // ("spa", assumed because framework === "astro") to actual "ssr".
    // The adapter also generates its own wrangler.json inside
    // dist/server/ whose "main" field points to entry.mjs — that's
    // the real Worker entrypoint, not the user-level wrangler.main.
    const effectiveRenderMode = vinext ? "worker" : astroCF ? "ssr" : renderMode;
    const effectiveHasWorker = vinext || astroCF ? true : isSSR || isWorker;
    const effectiveEntrypoint = vinext
      ? vinext.mainModule
      : astroCF
        ? "entry.mjs"
        : resolved.workerEntry;
    // The entry module's uploaded name, when known: the build output's own
    // (vinext, Astro), or worker.js for a worker bundled here.
    const mainModule = !serverFiles
      ? undefined
      : vinext
        ? vinext.mainModule
        : astroCF
          ? "entry.mjs"
          : isWorker
            ? "worker.js"
            : undefined;

    // Merge adapter-emitted bindings on top of user-declared ones.
    // `@astrojs/cloudflare` injects bindings the user's root
    // wrangler.jsonc never mentions — most notably SESSION (KV),
    // IMAGES, and `worker_loaders` — into `dist/server/wrangler.json`.
    // Without this merge, sandbox-api only provisions the user-visible
    // subset and the Worker crashes on runtime access to env.SESSION.
    // Adapter-merged bindings can include types beyond the SDK's
    // narrow union (worker_loader, images), so widen to the broader
    // shape sandbox-api accepts.
    let effectiveBindings: Array<{ type: string; bindingName: string }> =
      resolvedConfigToBindingRequirements(resolved);
    if (astroCF) {
      const adapterWranglerPath = join(workDir, astroCF.serverDir, "wrangler.json");
      if (existsSync(adapterWranglerPath)) {
        try {
          const adapterWrangler = JSON.parse(readFileSync(adapterWranglerPath, "utf-8"));
          effectiveBindings = mergeAdapterBindings(effectiveBindings, adapterWrangler);
        } catch {
          // Malformed adapter JSON — keep user-declared bindings only
        }
      }
    }

    // vinext's cloudflare.config.ts bindings, under their own names; the
    // user's config wins on a name conflict.
    if (vinext) {
      const taken = new Set(effectiveBindings.map((b) => b.bindingName));
      for (const b of vinext.bindings) {
        if (!taken.has(b.name)) effectiveBindings.push({ type: b.type, bindingName: b.name });
      }
    }
    const effectiveVars = { ...vinext?.vars, ...resolved.vars };
    const compatibilityDate = vinext?.compatibilityDate ?? resolved.compatibilityDate ?? undefined;
    const compatibilityFlags = vinext?.compatibilityFlags.length
      ? vinext.compatibilityFlags
      : resolved.compatibilityFlags.length > 0
        ? resolved.compatibilityFlags
        : undefined;

    log(
      "bundle",
      "info",
      `${fileList.length} assets, ${serverFiles ? Object.keys(serverFiles).length : 0} server files`,
    );

    // `[release] migrations`: ship the migrations for the deploy job to apply,
    // as `creek deploy` does. An unreadable file fails the build rather than
    // letting the migrations after it be applied.
    let releaseMigrations: MigrationBundle[] = [];
    if (resolved.releaseMigrations) {
      try {
        releaseMigrations = collectMigrations(workDir, { strict: true });
      } catch (err) {
        cleanup(repoDir);
        const message = err instanceof Error ? err.message : String(err);
        log("bundle", "error", message);
        return { error: "migrations_unreadable", message, logs };
      }
      log(
        "bundle",
        releaseMigrations.length > 0 ? "info" : "warn",
        releaseMigrations.length > 0
          ? `${releaseMigrations.length} migrations for [release] migrations`
          : "[release] migrations is on but no migrations were found",
      );
    }

    const result: BuildResult = {
      success: true,
      timing,
      logs,
      config: {
        wranglerSource: resolved.source.startsWith("wrangler") ? resolved.source : null,
        workerEntry: resolved.workerEntry,
        framework: resolved.framework,
        renderMode: effectiveRenderMode,
        summary: formatDetectionSummary(resolved),
      },
      install: installResult,
      build: buildResult,
      bundle: {
        manifest: {
          assets: fileList,
          hasWorker: effectiveHasWorker,
          entrypoint: effectiveEntrypoint,
          ...(mainModule ? { mainModule } : {}),
          renderMode: effectiveRenderMode,
          ...workerFirst(
            effectiveRenderMode,
            resolved.runWorkerFirst,
            vinext?.runWorkerFirst ?? null,
          ),
        },
        assets,
        serverFiles,
        resources: resolvedConfigToResources(resolved),
        bindings: effectiveBindings,
        vars: effectiveVars,
        compatibilityDate,
        compatibilityFlags,
        cron: resolved.cron.length > 0 ? resolved.cron : undefined,
        queue: resolved.queue || undefined,
        hint: deployHint ?? undefined,
        ...(releaseMigrations.length > 0
          ? { releaseMigrations: true, migrations: releaseMigrations }
          : {}),
      },
    };

    cleanup(repoDir);
    return result;
  } catch (err) {
    cleanup(repoDir);
    const msg = err instanceof Error ? err.message : String(err);
    log("cleanup", "fatal", msg, { stream: "stderr" });
    return { error: "internal", message: msg, logs };
  }
}

// --- Helpers ---

/**
 * Merge binding requirements emitted by an adapter's generated
 * `wrangler.json` on top of those derived from the user's root
 * config. Adapters (most notably `@astrojs/cloudflare`) inject bindings
 * the user never wrote — SESSION (KV), IMAGES, `worker_loaders` — and
 * the Worker will crash at runtime if we don't provision them.
 *
 * An adapter binding the user already declares (same name and type) is
 * added once. One under a name the user uses for another type is kept, so
 * the deploy refuses the bundle (`binding_conflict`, or the sandbox's own
 * check) instead of deploying a worker without the binding the adapter's
 * code reads.
 */
// SDK's `BindingRequirement` is currently typed to "d1"|"r2"|"kv"|"ai".
// Adapters can declare more (worker_loader for plugin sandboxes,
// images for the CF Images binding). We widen the union locally and
// hand the result back as a loosely-typed array — sandbox-api +
// deploy-core both accept `string` for binding type.
type BindingType = "d1" | "r2" | "kv" | "ai" | "worker_loader" | "images";
type BindingReq = { type: BindingType; bindingName: string };

export function mergeAdapterBindings(
  existing: ReadonlyArray<{ type: string; bindingName: string }>,
  adapterWrangler: Record<string, unknown>,
): BindingReq[] {
  // Keyed by type and name: an exact duplicate is dropped, a cross-type one
  // kept for the deploy to refuse.
  const seen = new Set(existing.map((b) => `${b.type}:${b.bindingName}`));
  // Cast existing entries; their type field is already one of the
  // narrower SDK union members, so this is safe.
  const out: BindingReq[] = existing.map((b) => ({
    type: b.type as BindingType,
    bindingName: b.bindingName,
  }));

  const push = (type: BindingType, bindingName: string) => {
    const key = `${type}:${bindingName}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ type, bindingName });
    }
  };

  const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

  for (const d1 of arr<{ binding?: string }>(adapterWrangler.d1_databases)) {
    if (d1.binding) push("d1", d1.binding);
  }
  for (const r2 of arr<{ binding?: string }>(adapterWrangler.r2_buckets)) {
    if (r2.binding) push("r2", r2.binding);
  }
  for (const kv of arr<{ binding?: string }>(adapterWrangler.kv_namespaces)) {
    if (kv.binding) push("kv", kv.binding);
  }
  // Plugin sandbox (Dynamic Workers) — the binding declaration alone
  // is what enables `env.LOADER`. No resource provisioning needed;
  // sandbox-api treats this as "declare-only".
  for (const wl of arr<{ binding?: string }>(adapterWrangler.worker_loaders)) {
    if (wl.binding) push("worker_loader", wl.binding);
  }
  // CF Images binding — account-level service, declare-only.
  const images = adapterWrangler.images as { binding?: string } | undefined;
  if (images?.binding) push("images", images.binding);
  return out;
}

/**
 * `run_worker_first` for the manifest, with the CLI's precedence: the
 * project's config (`[build].run_worker_first`, including an explicit
 * false) over the build output's (vinext's static-assets cache). Only a
 * worker-mode deploy runs a worker before its assets.
 */
export function workerFirst(
  renderMode: string,
  configured: boolean | string[] | null | undefined,
  fromOutput: boolean | string[] | null,
): { runWorkerFirst?: boolean | string[] } {
  if (renderMode !== "worker") return {};
  const value = configured ?? fromOutput;
  return value ? { runWorkerFirst: value } : {};
}

export interface BuildStep {
  cmd: string;
  args: string[];
  /** Run at the repo root (a workspace filter) or in the project dir. */
  at: "repo" | "project";
  timeoutMs: number;
}

/**
 * The commands that build the project. With a pnpm workspace cascade
 * (`cascadeTarget` set), workspace dependencies build with their own
 * `build` scripts first; the target builds with `buildScript`. A target
 * whose script is `build` builds in the same filter run, as before. Any
 * other script (vinext's `build:vinext`, where `build` is still
 * `next build`) runs on its own after its dependencies.
 */
export function buildSteps(
  pm: string,
  cascadeTarget: string | null,
  buildScript: string,
): BuildStep[] {
  if (!cascadeTarget) {
    return [{ cmd: pm, args: ["run", buildScript], at: "project", timeoutMs: 180_000 }];
  }
  if (buildScript === "build") {
    return [
      {
        cmd: "pnpm",
        args: ["--filter", `${cascadeTarget}...`, "build"],
        at: "repo",
        timeoutMs: 300_000,
      },
    ];
  }
  return [
    {
      cmd: "pnpm",
      args: ["--filter", `${cascadeTarget}^...`, "build"],
      at: "repo",
      timeoutMs: 300_000,
    },
    { cmd: "pnpm", args: ["run", buildScript], at: "project", timeoutMs: 180_000 },
  ];
}

/**
 * Detect whether the target should be built via `pnpm --filter` cascade
 * instead of a plain `pnpm run build` in the subdirectory.
 *
 * Trigger condition: the target's `package.json` imports at least one
 * internal `workspace:*` package AND the active PM is pnpm. In that
 * case, `pnpm install` has only symlinked the workspace packages;
 * their `dist/` still needs building (typically by running each
 * package's `build` script in topological order) before the target
 * can resolve imports like `@emdash-cms/cloudflare`.
 *
 * Non-pnpm monorepos fall back to the plain build — they don't have
 * equivalent filter syntax (yarn workspaces have `yarn workspaces focus`
 * but semantics differ). Surfacing the real stderr via Gap B is still
 * better than the old silent failure.
 */
export function detectWorkspaceCascade(
  targetDir: string,
  pm: string,
): { useCascade: boolean; targetName: string | null } {
  if (pm !== "pnpm") return { useCascade: false, targetName: null };
  const pkgPath = join(targetDir, "package.json");
  if (!existsSync(pkgPath)) return { useCascade: false, targetName: null };
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
      name?: string;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const hasWorkspaceDep = Object.values({
      ...pkg.dependencies,
      ...pkg.devDependencies,
    }).some((v) => typeof v === "string" && v.startsWith("workspace:"));
    if (!hasWorkspaceDep) return { useCascade: false, targetName: null };
    if (!pkg.name) return { useCascade: false, targetName: null };
    return { useCascade: true, targetName: pkg.name };
  } catch {
    return { useCascade: false, targetName: null };
  }
}

/**
 * Detect package manager by walking up the directory tree from `cwd`
 * until a lockfile or workspace root is found, or we reach `stopAt`
 * (the repo root, so we never escape the cloned project).
 *
 * Walking up matters for monorepos: the lockfile lives at the
 * workspace root, not inside `templates/starter/` or `apps/web/`.
 * Without this, a pnpm workspace subdir looks like `npm` to us,
 * `npm install` runs, and fails on `catalog:` / `workspace:*`
 * references — producing a misleading "no output files" error
 * three steps later.
 */
export function detectPM(cwd: string, stopAt: string): string {
  let dir = cwd;
  while (true) {
    if (existsSync(join(dir, "pnpm-lock.yaml")) || existsSync(join(dir, "pnpm-workspace.yaml")))
      return "pnpm";
    if (existsSync(join(dir, "yarn.lock"))) return "yarn";
    if (existsSync(join(dir, "package-lock.json"))) return "npm";
    if (dir === stopAt) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return "npm";
}

const IGNORE_DIRS = new Set(["node_modules", ".git", ".svn", ".next", ".nuxt", ".output"]);
const IGNORE_FILES = new Set([".DS_Store"]);

function collectAssetsBase64(
  dir: string,
  base?: string,
): { assets: Record<string, string>; fileList: string[] } {
  const b = base ?? dir;
  const assets: Record<string, string> = {};
  const fileList: string[] = [];

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name) || isLocalConfigPath(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = collectAssetsBase64(full, b);
      Object.assign(assets, sub.assets);
      fileList.push(...sub.fileList);
    } else if (entry.isFile() && !IGNORE_FILES.has(entry.name)) {
      const rel = relative(b, full);
      assets[rel] = readFileSync(full).toString("base64");
      fileList.push(rel);
    }
  }
  return { assets, fileList };
}

/**
 * The modules a worker reaches by relative import (its entry included) that lie
 * inside `assetsDir`, as paths relative to it. A bundler that code-splits emits
 * them beside the public files. Imports are listed, not resolved by esbuild, so
 * a computed `import()` or an optional missing module doesn't fail the build.
 */
function workerModulesInside(entryPath: string, assetsDir: string, workDir: string): string[] {
  const cwd = realpathSync(workDir);
  const metaPath = join(cwd, "__creek_worker_meta.json");
  const seen = new Set<string>();
  let batch = [realpathSync(entryPath)];
  while (batch.length > 0) {
    for (const file of batch) seen.add(file);
    const scripts = batch.filter((file) => /\.[cm]?[jt]sx?$/.test(file));
    if (scripts.length === 0) break;
    execFileSync(
      "esbuild",
      [
        ...scripts,
        "--bundle",
        "--external:*",
        "--format=esm",
        "--platform=neutral",
        "--entry-names=[dir]/[name]-[hash]",
        `--metafile=${metaPath}`,
        `--outdir=${join(cwd, "__creek_worker_meta")}`,
        "--log-level=error",
      ],
      { cwd, stdio: "pipe", timeout: 30_000 },
    );
    const meta = JSON.parse(readFileSync(metaPath, "utf-8")) as {
      inputs: Record<string, { imports: { path: string }[] }>;
    };
    const next = new Set<string>();
    for (const [input, { imports }] of Object.entries(meta.inputs)) {
      for (const { path } of imports) {
        if (!/^\.\.?\//.test(path) || path.includes("*")) continue;
        const target = resolveModule(resolve(cwd, dirname(input), path));
        if (target && !seen.has(target)) next.add(target);
      }
    }
    batch = [...next];
  }
  const root = realpathSync(assetsDir);
  return [...seen].map((file) => relative(root, file)).filter((p) => !p.startsWith(".."));
}

/** The file a relative import names, trying the extensions bundlers accept. */
function resolveModule(path: string): string | null {
  const extensions = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".json"];
  const candidates = [
    path,
    path.replace(/\.([cm]?)jsx?$/, ".$1ts"),
    path.replace(/\.jsx?$/, ".tsx"),
    ...extensions.map((ext) => path + ext),
    ...extensions.map((ext) => join(path, `index${ext}`)),
  ];
  const found = candidates.find((c) => existsSync(c) && statSync(c).isFile());
  return found ? realpathSync(found) : null;
}

/**
 * Apply template data: validate against creek-template.json schema,
 * merge into creek-data.json, remove creek-template.json.
 */
async function applyTemplateData(workDir: string, data: Record<string, unknown>): Promise<void> {
  const configPath = join(workDir, "creek-template.json");
  const dataPath = join(workDir, "creek-data.json");

  // Read defaults
  let defaults: Record<string, unknown> = {};
  if (existsSync(dataPath)) {
    defaults = JSON.parse(readFileSync(dataPath, "utf-8"));
  }
  const merged = { ...defaults, ...data };

  // Validate against schema if creek-template.json exists
  if (existsSync(configPath)) {
    const templateConfig = JSON.parse(readFileSync(configPath, "utf-8"));
    if (templateConfig.schema) {
      const { default: Ajv } = await import("ajv");
      const ajv = new Ajv({ allErrors: true, useDefaults: true });
      const { $schema: _, ...schemaWithoutMeta } = templateConfig.schema;
      const validate = ajv.compile(schemaWithoutMeta);

      if (!validate(merged)) {
        const errors = (validate.errors ?? [])
          .map((e: any) => `${e.instancePath || "/"}: ${e.message}`)
          .join("; ");
        throw new Error(`Template data validation failed: ${errors}`);
      }
    }
    // Remove creek-template.json (metadata, not project file)
    rmSync(configPath);
  }

  // Write merged data
  writeFileSync(dataPath, JSON.stringify(merged, null, 2) + "\n");
}

function cleanup(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
}
