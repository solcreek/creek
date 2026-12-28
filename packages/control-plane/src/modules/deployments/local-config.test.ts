import { expect, test } from "vitest";
import { isLocalConfigPath as inDeployCore } from "@solcreek/deploy-core/local-config";
import { isLocalConfigPath as inSdk } from "@solcreek/sdk";

test("the SDK and deploy-core agree on what local configuration is", () => {
  const names = [".env", ".env.x", ".envrc", ".environment", ".dev.vars", ".dev.vars.x"];
  names.push(".dev.varsx", ".npmrc", ".wrangler", ".wrangler.x", ".well-known", "env", "a.env");
  const paths = names.flatMap((n) => [n, `/${n}`, `a/${n}`, `a\\${n}`, `${n}/b`, n.toUpperCase()]);
  expect(paths.filter(inSdk)).toEqual(paths.filter(inDeployCore));
  expect(paths.filter(inSdk)).toContain("a/.dev.vars.x");
});
