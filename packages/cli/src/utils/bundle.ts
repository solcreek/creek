import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import {
  applyAssetsIgnore,
  ASSETS_IGNORE_FILE,
  isLocalConfigPath,
  parseProjectGitignore,
} from "@solcreek/sdk";

export interface BundleAssets {
  assets: Record<string, string>; // path -> base64
  fileList: string[];
}

export interface CollectedAssets extends BundleAssets {
  /** Local configuration and git-ignored files left out, for the deploy to report. */
  skipped: string[];
}

const IGNORED_DIRS = new Set(["node_modules", ".git", ".svn", ".hg", ".next", ".nuxt", ".output"]);

const IGNORED_FILES = new Set([
  ".DS_Store",
  "Thumbs.db",
  ".gitignore",
  ".eslintcache",
  "creek.toml",
  "wrangler.toml",
  "wrangler.json",
  "wrangler.jsonc",
]);

/** What tells a project root from a build output dir, which can carry a copied `.gitignore`. */
const PROJECT_ROOT_FILES = [
  ".git",
  "package.json",
  "creek.toml",
  "wrangler.toml",
  "wrangler.json",
  "wrangler.jsonc",
];

function isIgnored(name: string): boolean {
  return (
    (name.startsWith(".") && IGNORED_FILES.has(name)) ||
    IGNORED_FILES.has(name) ||
    name.endsWith("~") ||
    name.endsWith(".swp")
  );
}

/**
 * Collect every asset under `dir`, minus what the `.assetsignore` at its
 * root excludes (Wrangler's asset exclusion file). Every asset upload —
 * framework builds and `creek deploy <dir>` alike — goes through here, so
 * the exclusions hold on all of them.
 *
 * Local configuration is always left out. When `dir` is a project root with a
 * `.gitignore`, so is what that file ignores, web assets aside.
 */
export function collectAssets(dir: string): CollectedAssets {
  const gitignorePath = join(dir, ".gitignore");
  const isProjectRoot = PROJECT_ROOT_FILES.some((name) => existsSync(join(dir, name)));
  const gitignored =
    isProjectRoot && existsSync(gitignorePath)
      ? parseProjectGitignore(readFileSync(gitignorePath, "utf-8"))
      : () => false;
  const skipped: string[] = [];
  const collected = collectTree(dir, dir, (relPath) => {
    // A git-ignored directory is still walked: it can hold web assets.
    const isDir = relPath.endsWith("/");
    const skip = isLocalConfigPath(relPath) || (!isDir && gitignored(relPath));
    if (skip) skipped.push(relPath);
    return skip;
  });
  const ignorePath = join(dir, ASSETS_IGNORE_FILE);
  const ignoreContent = existsSync(ignorePath) ? readFileSync(ignorePath, "utf-8") : null;
  return { ...applyAssetsIgnore(ignoreContent, collected.assets, collected.fileList), skipped };
}

/** One line naming the files a deploy left out, or null when there are none. */
export function skippedSummary(skipped: string[]): string | null {
  if (skipped.length === 0) return null;
  const shown = skipped.slice(0, 8).join(", ");
  const rest = skipped.length > 8 ? `, and ${skipped.length - 8} more` : "";
  return `Not uploaded (local configuration or git-ignored): ${shown}${rest}`;
}

function collectTree(dir: string, base: string, skip: (relPath: string) => boolean): BundleAssets {
  const assets: Record<string, string> = {};
  const fileList: string[] = [];

  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;

    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (skip(`${relative(base, fullPath)}/`)) continue;
      const sub = collectTree(fullPath, base, skip);
      Object.assign(assets, sub.assets);
      fileList.push(...sub.fileList);
    } else if (entry.isFile() && !isIgnored(entry.name)) {
      const relPath = relative(base, fullPath);
      if (skip(relPath)) continue;
      const content = readFileSync(fullPath);
      assets[relPath] = content.toString("base64");
      fileList.push(relPath);
    }
  }

  return { assets, fileList };
}
