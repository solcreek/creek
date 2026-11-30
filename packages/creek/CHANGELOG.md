# creek

The umbrella package — re-exports [`@solcreek/cli`](../cli/CHANGELOG.md)
under the `creek`/`ck`/`crk` binaries and [`@solcreek/runtime`](../runtime)
under `/react` and `/hono` subpaths.

## 0.4.59

- Bundles [`@solcreek/cli@0.4.59`](../cli/CHANGELOG.md#0459): Next.js
  deploys use adapter 0.2.26, so pages rendered on demand no longer log
  `ERR_STREAM_PREMATURE_CLOSE`.

## 0.4.58

- Bundles [`@solcreek/cli@0.4.58`](../cli/CHANGELOG.md#0458) and requires
  [`@solcreek/sdk@0.4.28`](../sdk/CHANGELOG.md#0428): Next.js builds use the
  project's own Next and adapter 0.2.25, so pages not prerendered and 404s no
  longer return 500; `creek doctor --auth`; `creek deploy --path <subdir>`;
  clearer auth failures; and the primary custom domain as the production URL.
  Publish `sdk@0.4.28` before `cli@0.4.58` / `creek@0.4.58`.

## 0.4.57

- Bundles [`@solcreek/cli@0.4.57`](../cli/CHANGELOG.md#0457) and requires
  [`@solcreek/sdk@0.4.27`](../sdk/CHANGELOG.md#0427): no zod below 4.6.6 in the
  dependency tree (GHSA-mrhx-c7xc-m3w5), `creek domains primary` and
  `creek domains redirect`, and a first deploy that fails no longer leaves an
  empty project. Publish `sdk@0.4.27` before `cli@0.4.57` / `creek@0.4.57`.

## 0.4.56

- Bundles [`@solcreek/cli@0.4.56`](../cli/CHANGELOG.md#0456) and requires
  [`@solcreek/sdk@0.4.26`](../sdk/CHANGELOG.md#0426): `creek deploy` uploads
  server files in parallel, with per-request timeouts, retries and progress,
  so a vinext deploy of hundreds of modules takes seconds instead of minutes
  and no longer hangs on one stalled request. Publish `sdk@0.4.26` before
  `cli@0.4.56` / `creek@0.4.56`.

## 0.4.55

- Bundles [`@solcreek/cli@0.4.55`](../cli/CHANGELOG.md#0455) and requires
  [`@solcreek/sdk@0.4.25`](../sdk/CHANGELOG.md#0425): every project command
  takes `--project` and never guesses from the directory name; `deploy --prod`
  never ends in a sandbox; every deploy result names its `deploymentId`, which
  `creek deployments get` / `wait` and `creek status <id>` follow; re-running
  resource, `env rm` and `domains rm` commands converges with
  `alreadyExists` / `alreadyAbsent`; `creek whoami` shows the key in use, and
  the new `creek logout [--revoke]` and `creek keys` manage it; every `--json`
  result has `ok`, `logs --json` ends with a summary line, and network failures
  are `api_unreachable` everywhere. Several `--json` shapes and exit codes
  change: read the CLI's [Compatibility](../cli/CHANGELOG.md#compatibility)
  list before upgrading an agent. Publish `sdk@0.4.25` before `cli@0.4.55` /
  `creek@0.4.55`.
- **The bundled agent skill (`skills/creek`)** documents all of the above, and
  corrects `queue send` with a JSON body (`--parseJson`, not `--json`), cron
  testing in `creek dev` (type `cron`; there is no `--trigger-cron`), the
  legacy `d1` / `r2` / `kv` keys (ignored, reported as `CK-RESOURCES-KEYS`),
  the non-TTY deploy gate (`--yes` passes it too) and `deploy --wait`.

## 0.4.54

- Bundles [`@solcreek/cli@0.4.54`](../cli/CHANGELOG.md#0454): Next.js deploys
  build with `@solcreek/adapter-creek@0.2.24`. Server actions on edge pages,
  wasm imports in middleware and edge routes, server source maps, Web Workers,
  `next/og` on the node runtime and pages under a route group now work. Still
  requires `@solcreek/sdk@0.4.24`.

## 0.4.53

- Bundles [`@solcreek/cli@0.4.53`](../cli/CHANGELOG.md#0453) and requires
  [`@solcreek/sdk@0.4.24`](../sdk/CHANGELOG.md#0424): `--json` errors carry the
  API's code and fields (`apiError`, `details`), an unreachable server is
  `api_unreachable` with `reason` and a command-wide `retryable` /
  `mayHaveApplied`, writes no longer follow redirects, and Next.js deploys
  build with `@solcreek/adapter-creek@0.2.22`, so Edge-runtime pages and
  routes no longer return 500. Publish `sdk@0.4.24` before `cli@0.4.53` /
  `creek@0.4.53`.

## 0.4.52

- Bundles [`@solcreek/cli@0.4.52`](../cli/CHANGELOG.md#0452) and requires
  [`@solcreek/sdk@0.4.23`](../sdk/CHANGELOG.md#0423): a worker can have up to
  4,999 modules, up from 500. Publish `sdk@0.4.23` before `cli@0.4.52` /
  `creek@0.4.52`.

## 0.4.51

- Bundles [`@solcreek/cli@0.4.51`](../cli/CHANGELOG.md#0451) and requires
  [`@solcreek/sdk@0.4.22`](../sdk/CHANGELOG.md#0422): `creek env set`
  and `creek env rm` take `--target production|preview|all`, so production and
  preview deploys can get different values, and `creek env ls` shows each
  value's target.

## 0.4.50

- Bundles [`@solcreek/cli@0.4.50`](../cli/CHANGELOG.md#0450): `creek db delete`
  and `creek cache delete` say the data is deleted permanently and ask for
  confirmation, `creek storage delete` says only an empty bucket is deleted,
  and Next.js deploys log the build they run, build even with an empty
  `[build] command`, and say how old a `--skip-build` deploy's build is.
  Requires `@solcreek/sdk@0.4.21` (unchanged).

## 0.4.49

- Bundles [`@solcreek/cli@0.4.49`](../cli/CHANGELOG.md#0449): Next.js deploys
  build with `@solcreek/adapter-creek@0.2.20`, so workers with non-Latin text
  use half the source memory. Requires `@solcreek/sdk@0.4.21` (unchanged).

## 0.4.48

- Bundles [`@solcreek/cli@0.4.48`](../cli/CHANGELOG.md#0448) and requires
  [`@solcreek/sdk@0.4.21`](../sdk/CHANGELOG.md#0421): vinext apps deploy (with
  `--dry-run`, `creek doctor` and `creek init` support), `.assetsignore` is
  honoured on every deploy, deploys name the worker's entry file, a worker over
  500 modules stops the deploy, and `--skip-build` deploys the local output.
  Publish `sdk@0.4.21` before `cli@0.4.48` / `creek@0.4.48`.

## 0.4.47

- Bundles [`@solcreek/cli@0.4.47`](../cli/CHANGELOG.md#0447) and requires
  [`@solcreek/sdk@0.4.20`](../sdk/CHANGELOG.md#0420): `[release] migrations`
  ships migrations with production deploys, `db/migrations` detection, a SQL
  splitter that ignores semicolons in comments and strings, `--json` output that
  keeps stdout to the result alone, working template deploys, and the Next.js
  adapter floor raised to 0.2.19 (size guard on the 64 MiB uncompressed limit).
  Publish `sdk@0.4.20` before `cli@0.4.47` / `creek@0.4.47`.

## 0.4.46

- Bundles [`@solcreek/cli@0.4.46`](../cli/CHANGELOG.md#0446) and requires
  [`@solcreek/sdk@0.4.19`](../sdk/CHANGELOG.md#0419): code-split pre-bundled
  workers deploy with all their modules (and fail closed on unresolvable
  imports), `[build] run_worker_first`, and custom-domain output that prints
  the API's records (`cname.bycreek.com`, apex guidance) instead of a hard-coded
  target. Publish `sdk@0.4.19` before `cli@0.4.46` / `creek@0.4.46`.

## 0.4.45

- Bundles [`@solcreek/cli@0.4.45`](../cli/CHANGELOG.md#0445) and requires
  [`@solcreek/sdk@0.4.18`](../sdk/CHANGELOG.md#0418) (`planRollback`). Unknown
  flags (`--dry-run` / `--yes` on a command that does not declare them) fail
  closed instead of being dropped, and implicit rollback skips synthetic
  `triggerType=rollback` rows. Also ships the unpublished agent-experience work
  that was already on git `main` (help JSON, mutating `--dry-run`, `nextStep`
  with `--sandbox` / `--prod`, login fail-closed, deploy `proof`). Publish
  `sdk@0.4.18` before `cli@0.4.45` / `creek@0.4.45`.

## 0.4.41

- Bundles [`@solcreek/cli@0.4.41`](../cli/CHANGELOG.md#0441): `creek deploy
  --wait <duration>` to extend the poll budget past the old fixed 2 minutes
  (so CI/automation observes the real terminal state), a classified
  `errorCode` + hint on a failed deploy (e.g. `[activation_timeout]`, also in
  `--json`) instead of a bare "Unknown error", and migration-drift warnings in
  `creek deployments logs` for failed/background deploys — not just on success.

## 0.4.40

- Bundles [`@solcreek/cli@0.4.40`](../cli/CHANGELOG.md#0440): requires the
  Next.js adapter ≥ 0.2.14 and rejects the broken 0.2.13 (whose default-on
  worker minify 500'd Prisma driver-adapter apps with `PrismaD1 is not a
  constructor`), so a deploy pulls the fixed adapter instead of reusing a
  cached broken one.

## 0.4.39

- Bundles [`@solcreek/cli@0.4.39`](../cli/CHANGELOG.md#0439): structured
  `{ ok: false, error, message }` output on failures in `--json` mode across
  deploy and the resource/project commands, a non-zero exit when a turbo cache
  deploy fails or times out, and correct migration-drift reporting for projects
  that bind more than one D1.

## 0.4.24

### Changes

- Bundles `@solcreek/cli@0.4.24`: `creek init --db` adds a database
  non-interactively (and init says when the prompt was skipped),
  `creek init <name>` sets the project name, doctor and deploy flag
  resources declared without a worker entry, and the "nothing to deploy"
  guidance covers the worker entry alongside the build output.

## 0.4.23

### Changes

- Bundles `@solcreek/cli@0.4.23`: `creek init` help lists the files it
  creates, `creek doctor --json` prints a human summary to stderr, the two
  SQLite doctor findings cross-reference each other, and `… attach --to`
  shows a `<project>` value placeholder.

## 0.4.22

### Changes

- Bundles `@solcreek/cli@0.4.22`: Next.js deploys set up the Creek adapter
  automatically, `creek deploy` requires `--yes` to run non-interactively
  (CI / agents), and the Next.js `doctor` / `--dry-run` guidance is clearer.

## 0.4.3

### Changes

- Bundles `@solcreek/cli@^0.4.6`. The CLI bump removes `miniflare`
  from runtime dependencies entirely, taking ~146MB out of every
  first install (workerd + sharp transitive deps were the bulk).
  `npx creek deploy` now installs in ~3–5 seconds instead of ~20s,
  and the sharp postinstall warnings are gone. `creek dev` users
  install miniflare once per project (or globally) on demand.

- Also in 0.4.6: the `gh:owner/repo` shorthand for GitHub repos,
  matching the `gh` CLI convention. `npx creek deploy gh:user/repo`
  works alongside the full-URL form.

See [`@solcreek/cli@0.4.6`](../cli/CHANGELOG.md) for details.

## 0.4.2

### Changes

- Bundles `@solcreek/cli@^0.4.5` and `@solcreek/sdk@^0.4.2`. The CLI
  bump brings: `creek deploy --dry-run` for agent-safe plan preview,
  first-class Astro framework detection so `npx creek deploy <astro-repo-url>`
  just works, a static-site fast path so `echo '<h1>Hi</h1>' > index.html
  && npx creek deploy` finally doesn't crash on the missing package.json,
  and a full doc scrub replacing the dead `--demo` flag with
  `creek deploy --template landing`. See
  [`@solcreek/cli@0.4.5`](../cli/CHANGELOG.md) for the full list.

## 0.4.1

### Changes

- Bundles `@solcreek/cli@^0.4.4` — this is the important bump. 0.4.4
  adds `creek deploy --from-github [--project <slug>]`, which skips
  the local build and triggers a remote deploy of the project's
  latest production-branch commit via its stored GitHub connection.
  End users who install via `npm install creek` (or `npx creek`)
  were pinned to `@solcreek/cli@0.4.3` before this release and did
  not have the flag.

### Internal

- Switched the `@solcreek/cli` + `@solcreek/runtime` dependency
  specifiers from loose version ranges (`>=0.3.7`, `^0.2.3`) to
  `workspace:^`. pnpm rewrites this to `^X.Y.Z` at publish time
  using the workspace's current versions, which both keeps local
  development honest (the umbrella's `bin.js` now loads the
  in-tree CLI instead of whatever old version pnpm happened to
  pull from the store) and tightens the published constraint.

## 0.4.0

- Previous release. Loose dep ranges meant end users may have
  received any 0.3.x – 0.4.x CLI depending on install time.

## 0.3.12

- Last release before the 0.4.x line.
