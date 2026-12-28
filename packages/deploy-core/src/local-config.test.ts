import { describe, expect, test } from "vitest";
import { isLocalConfigPath, isLocalConfigRequest } from "./local-config";

describe("isLocalConfigPath", () => {
  test.each([
    ".env",
    "/.env.staging",
    ".env.development.local",
    ".envrc",
    ".dev.vars",
    ".dev.vars.production",
    ".npmrc",
    ".wrangler/state/v3/d1/db.sqlite",
    "apps/web/.env.local",
    "apps\\web\\.dev.vars",
    ".ENV",
  ])("%s is local configuration", (path) => {
    expect(isLocalConfigPath(path)).toBe(true);
  });

  test.each([
    "index.html",
    "_headers",
    ".well-known/security.txt",
    ".environment/a.js",
    "assets/env.js",
    "docs/dev.vars.html",
    "a.env",
  ])("%s is site content", (path) => {
    expect(isLocalConfigPath(path)).toBe(false);
  });
});

describe("isLocalConfigRequest", () => {
  test.each([
    "/.env.staging",
    "/.dev.vars",
    "//.dev.vars",
    "/%2Edev%2evars",
    "/%2F.dev.vars",
    "/.wrangler/state/db.sqlite",
  ])("%s has no route", (path) => {
    expect(isLocalConfigRequest(path)).toBe(true);
  });

  test.each(["/", "/.well-known/acme-challenge/x", "/repo/blob/.env.example", "/%zz", "/env"])(
    "%s reaches the app",
    (path) => {
      expect(isLocalConfigRequest(path)).toBe(false);
    },
  );
});
