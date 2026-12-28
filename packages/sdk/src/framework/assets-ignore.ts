/**
 * `.assetsignore` — asset exclusion patterns read from the root of the
 * assets directory, as Wrangler does. Build tools write one to keep build
 * metadata out of the public asset bundle (vinext lists `.vite`, whose
 * `manifest.json` would otherwise be served).
 *
 * Patterns follow gitignore, matched by the `ignore` package — the same
 * matcher Wrangler uses — so a file Wrangler would keep private stays
 * private here too. The file itself is never uploaded.
 */

import ignore from "ignore";

export const ASSETS_IGNORE_FILE = ".assetsignore";

/** Compile `.assetsignore` content into a predicate over asset paths. */
export function parseAssetsIgnore(content: string): (relPath: string) => boolean {
  const matcher = ignore().add(content);
  return (relPath: string) => {
    const path = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (path === ASSETS_IGNORE_FILE) return true;
    return matcher.ignores(path);
  };
}

/**
 * Drop ignored entries from collected assets. `assets` keys and `fileList`
 * entries are paths relative to the assets dir, with or without a leading
 * `/`. Returns the inputs unchanged when there is no `.assetsignore`.
 */
export function applyAssetsIgnore<T>(
  ignoreContent: string | null,
  assets: Record<string, T>,
  fileList: string[],
): { assets: Record<string, T>; fileList: string[] } {
  if (ignoreContent === null) return { assets, fileList };
  const ignored = parseAssetsIgnore(ignoreContent);
  return {
    assets: Object.fromEntries(Object.entries(assets).filter(([p]) => !ignored(p))),
    fileList: fileList.filter((p) => !ignored(p)),
  };
}

const LOCAL_CONFIG_NAME = /^(?:\.env(?:rc|\..*)?|\.dev\.vars(?:\..*)?|\.npmrc|\.wrangler)$/i;

/**
 * True when any segment of an asset path names local tool configuration
 * (dotenv files, Wrangler's local state, `.npmrc`), which is never site
 * content. The deploy servers apply the same rule (`@solcreek/deploy-core`).
 */
export function isLocalConfigPath(path: string): boolean {
  return path.split(/[\\/]/).some((segment) => LOCAL_CONFIG_NAME.test(segment));
}

/** What a site serves. Often git-ignored because a build writes it. JSON is not here: it is also what credentials come in. */
const WEB_ASSET =
  /(?:\.(?:html?|css|m?js|cjs|map|wasm|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|webmanifest|xml|pdf)|(?:^|\/)(?:robots\.txt|_headers|_redirects))$/i;

/**
 * Compile the `.gitignore` of an assets dir that is itself a project root into
 * a predicate over the files a deploy leaves out. Git-ignored web assets stay
 * in: a static site's pages commonly load build output that is not committed.
 * A `*` line marks a wholly generated directory, where being ignored says
 * nothing about a single file.
 */
export function parseProjectGitignore(content: string): (relPath: string) => boolean {
  if (content.split(/\r?\n/).some((line) => line.trim() === "*")) return () => false;
  const matcher = ignore().add(content);
  return (relPath: string) => {
    const path = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
    return !WEB_ASSET.test(path) && matcher.ignores(path);
  };
}
