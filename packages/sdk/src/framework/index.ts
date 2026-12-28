import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Framework } from "../types/index.js";
import { VINEXT_ASSETS_DIR } from "./vinext.js";

interface PackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

export function detectFramework(packageJson: PackageJson): Framework | null {
  const allDeps = {
    ...packageJson.dependencies,
    ...packageJson.devDependencies,
  };

  // SSR / meta frameworks (order matters — check specific before generic)
  // vinext before next: `vinext init` keeps the `next` dependency, so a
  // migrated project has both and must build with vinext, not Next.js.
  if (allDeps["vinext"]) return "vinext";
  if (allDeps["next"]) return "nextjs";
  if (allDeps["@tanstack/react-start"]) return "tanstack-start";
  if (allDeps["react-router"]) return "react-router";
  if (allDeps["@sveltejs/kit"]) return "sveltekit";
  if (allDeps["@solidjs/start"]) return "solidstart";
  if (allDeps["nuxt"]) return "nuxt";

  // Astro — its own build tool (not Vite-wrapped from our detection POV),
  // outputs static HTML to dist/ by default. SSR mode also supported via
  // astro adapters but we treat the common SSG case first.
  if (allDeps["astro"]) return "astro";

  // VitePress — Vue-based docs site generator. Check BEFORE vite-vue
  // because vitepress bundles vite + vue transitively; without this
  // check a VitePress project would slip through as vite-vue and ship
  // with the wrong build output directory.
  if (allDeps["vitepress"]) return "vitepress";

  // SPA frameworks (Vite-wrapped)
  if (allDeps["vite"]) {
    if (allDeps["react"] || allDeps["react-dom"]) return "vite-react";
    if (allDeps["vue"]) return "vite-vue";
    if (allDeps["svelte"]) return "vite-svelte";
    if (allDeps["solid-js"]) return "vite-solid";
  }

  return null;
}

// Next.js >= 16.2.3 builds through the Creek adapter, which writes to
// .creek/adapter-output. Older versions use the legacy path (.open-next).
const NEXTJS_ADAPTER_OUTPUT = ".creek/adapter-output";
const NEXTJS_LEGACY_OUTPUT = ".open-next";
const NEXTJS_ADAPTER_MIN = "16.2.3";

/** major.minor.patch >= comparison (ignores prerelease/build tags). */
function semverGte(version: string, target: string): boolean {
  const parse = (v: string) => v.split(".").map((n) => parseInt(n, 10) || 0);
  const [aMaj, aMin, aPat] = parse(version);
  const [bMaj, bMin, bPat] = parse(target);
  if (aMaj !== bMaj) return aMaj > bMaj;
  if (aMin !== bMin) return aMin > bMin;
  return aPat >= bPat;
}

/**
 * Resolve the build output dir for Next.js. The deployable output is
 * produced by `creek deploy`, not the user's `next build`: the adapter
 * path (Next.js >= 16.2.3) writes .creek/adapter-output, the legacy path
 * writes .open-next. With cwd we read the installed version to pick;
 * without it (or if undetectable) we default to the modern adapter output.
 */
function getNextjsBuildOutput(cwd?: string): string {
  if (!cwd) return NEXTJS_ADAPTER_OUTPUT;
  try {
    const { version } = JSON.parse(
      readFileSync(join(cwd, "node_modules/next/package.json"), "utf-8"),
    );
    return typeof version === "string" && !semverGte(version, NEXTJS_ADAPTER_MIN)
      ? NEXTJS_LEGACY_OUTPUT
      : NEXTJS_ADAPTER_OUTPUT;
  } catch {
    return NEXTJS_ADAPTER_OUTPUT;
  }
}

export function getDefaultBuildOutput(framework: Framework | null, cwd?: string): string {
  switch (framework) {
    case "nextjs":
      return getNextjsBuildOutput(cwd);
    case "vinext":
      return VINEXT_ASSETS_DIR;
    case "react-router":
      return "build/client";
    case "sveltekit":
      return ".svelte-kit/output/client";
    case "solidstart":
    case "nuxt":
      return ".output/public";
    case "astro":
    case "tanstack-start":
    case "vite-react":
    case "vite-vue":
    case "vite-svelte":
    case "vite-solid":
      return "dist";
    case "vitepress":
      // Default VitePress outDir when the `.vitepress/config.*` is at
      // the project root. Projects that keep their docs in a
      // subfolder (the common `docs/` pattern) use the deploy button's
      // subpath support so this detection runs against that subfolder
      // as the effective project root.
      return ".vitepress/dist";
    default:
      return "dist";
  }
}

export function getDefaultBuildCommand(framework: Framework | null): string {
  return "npm run build";
}

/**
 * Detect Next.js deploy mode from project context.
 * - "static": output: "export" detected → deploy as static files
 * - "opennext": SSR mode → Creek auto-manages @opennextjs/cloudflare
 * - "unknown": not a Next.js project
 *
 * @param projectDir - optional: check next.config for `output: "export"`
 */
export function detectNextjsMode(
  packageJson: PackageJson,
  projectDir?: string,
): "static" | "opennext" | "unknown" {
  const allDeps = { ...packageJson.dependencies, ...packageJson.devDependencies };
  if (!allDeps["next"]) return "unknown";

  // Check if next.config has output: "export"
  if (projectDir) {
    for (const name of ["next.config.ts", "next.config.js", "next.config.mjs"]) {
      const configPath = join(projectDir, name);
      if (existsSync(configPath)) {
        try {
          const content = readFileSync(configPath, "utf-8");
          // Simple heuristic — check for output: "export" in source
          if (/output\s*:\s*["']export["']/.test(content)) return "static";
        } catch {}
      }
    }
  }

  // Default: SSR mode — Creek will auto-install @opennextjs/cloudflare
  return "opennext";
}

/**
 * Detect if the project is in a monorepo.
 * Checks for workspace config files in parent directories.
 */
export function detectMonorepo(projectDir: string): { isMonorepo: boolean; root: string | null } {
  let dir = resolve(projectDir);

  while (dir !== dirname(dir)) {
    dir = dirname(dir);
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return { isMonorepo: true, root: dir };
    if (existsSync(join(dir, "turbo.json"))) return { isMonorepo: true, root: dir };
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
      if (pkg.workspaces) return { isMonorepo: true, root: dir };
    } catch {}
  }

  return { isMonorepo: false, root: null };
}

/** Get the path to the SSR server entry relative to the build output directory */
export function getSSRServerEntry(framework: Framework | null): string | null {
  switch (framework) {
    case "nextjs":
      return "worker.js";
    case "tanstack-start":
      return "server/server.js";
    case "react-router":
      return "../server/index.js";
    case "sveltekit":
      return "../server/index.js";
    case "nuxt":
      return "../server/index.mjs";
    case "solidstart":
      return "../server/index.mjs";
    default:
      return null;
  }
}

/** Get the subdirectory within build output that contains client assets */
export function getClientAssetsDir(framework: Framework | null): string | null {
  switch (framework) {
    case "nextjs":
      return "assets";
    case "tanstack-start":
      return "client";
    case "react-router":
      return null;
    case "sveltekit":
      return null;
    case "nuxt":
      return null;
    case "solidstart":
      return null;
    default:
      return null;
  }
}

// Re-export server file utilities
export {
  getSSRServerDir,
  collectServerFiles,
  isPreBundledFramework,
  detectAstroCloudflareBuild,
  WORKER_MODULE_LIMIT,
} from "./server-files.js";

// `.assetsignore` (Wrangler's asset exclusion file)
export {
  parseAssetsIgnore,
  applyAssetsIgnore,
  ASSETS_IGNORE_FILE,
  isLocalConfigPath,
  parseProjectGitignore,
} from "./assets-ignore.js";

// vinext Cloudflare Build Output
export {
  detectVinextBuild,
  collectVinextServerFiles,
  parseVinextWorkerConfig,
  vinextBuildScript,
  VINEXT_OUTPUT_DIR,
  VINEXT_SERVER_DIR,
  VINEXT_ASSETS_DIR,
  type VinextBuild,
} from "./vinext.js";

// Pure deploy-shape resolver (input: detection results; output: plan)
export {
  planDeploy,
  type PlanDeployInput,
  type PlanDeployResult,
  type DeployPlan,
  type WorkerStrategy,
} from "./deploy-plan.js";

// Post-deploy UI hints (shallow framework-aware metadata)
export { detectEmdash, resolveDeployHint, type DeployHint } from "./hints.js";

// SQLite dump → D1-compatible SQL transform
export { sqliteDumpToD1, splitStatements } from "./sqlite-to-d1.js";
