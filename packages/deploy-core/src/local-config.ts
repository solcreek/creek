/**
 * Local tool configuration (dotenv files, Wrangler's local state, `.npmrc`) is
 * not site content: deploys leave it out and the edge has no route for it.
 *
 * The CLI and the build container apply the same rule through
 * `@solcreek/sdk`'s `isLocalConfigPath`. This package has no dependencies, so
 * it keeps its own copy; control-plane's local-config.test.ts holds the two
 * equal.
 */
const LOCAL_CONFIG_NAME = /^(?:\.env(?:rc|\..*)?|\.dev\.vars(?:\..*)?|\.npmrc|\.wrangler)$/i;

/** True when any segment of an asset path names local tool configuration. */
export function isLocalConfigPath(path: string): boolean {
  return path.split(/[\\/]/).some((segment) => LOCAL_CONFIG_NAME.test(segment));
}

/**
 * True when a request path's first segment names local tool configuration.
 * First segment only: deeper paths can be an application's own routes, such as
 * a code browser's `/repo/blob/.env.example`. Decoded once and with empty
 * segments dropped, as Static Assets resolves a path to a file.
 */
export function isLocalConfigRequest(pathname: string): boolean {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {} // malformed escapes name no uploaded file
  const first = decoded.split(/[\\/]/).find((segment) => segment !== "");
  return first !== undefined && LOCAL_CONFIG_NAME.test(first);
}
