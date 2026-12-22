# Creek CLI — Common Workflows

## First local preview

Build and test locally with the project's dev server or `creek dev`. Use sample data for unreviewed code. An optional `creek init --json` writes `creek.toml` only. Add an `index.html` or a real app before planning a release. A preview request never authorizes publishing.

## First sign-in and publication on Creek Cloud

1. For a requested cloud operation, check `creek whoami --json`. If signed in, check the identity and permissions. Stop on invalid credentials or an unexpected `CREEK_TOKEN` override.
2. For `not_authenticated` with no credential source, look for `login.command` equal to `creek login --browser --json`. On the user's desktop, explain that the CLI saves a full-access key locally. With their permission, launch that exact command once. The user signs up or signs in and approves access in their own browser. If the browser blocks the direct connection, the user can choose **Open local CLI tab** while the CLI is waiting. Stop on a timeout or unconfirmed cleanup and have the user review unused keys before retrying. Otherwise ask the user to run `creek login` in a terminal on the same computer.
3. For remote agents and CI, configure `CREEK_TOKEN` through the runner's secret store. Never request keys or callback URLs in chat. Recheck `creek whoami --json` before resuming the original task.

Only for an approved production release, check the project, target and `wouldDeploy` before publishing. Stop on `sandbox_disabled` and offer a local preview.

```bash
creek deploy --prod --dry-run --json
creek deploy --prod --json
creek verify <url> --json
```

## Update & rollback

```bash
creek deploy --prod --json             # Deploy new version; the result names deploymentId
creek deployments wait <ID> --json     # Follow it to active / failed (after a timeout)
creek deployments --json               # View history
creek rollback --dry-run --json        # See which deployment would become production
creek rollback --json                  # Previous real deploy (skips triggerType=rollback rows)
creek rollback <ID> --json             # Rollback to specific deployment
```

## Custom domain

```bash
creek domains add app.example.com --json     # Add domain
# User sets DNS: CNAME app.example.com → cname.bycreek.com (records: `creek domains show app.example.com --json`)
creek domains activate app.example.com --json # Activate after DNS
creek domains ls --json                       # Verify status
```

## Supported Frameworks

**SPA**: vite-react, vite-vue, vite-svelte, vite-solid, static HTML, astro
**SSR**: nextjs, vinext, react-router, sveltekit, nuxt, solidstart, tanstack-start

Not every SSR framework has equal support yet — check
[creek.dev/docs/getting-started](https://creek.dev/docs/getting-started)
for the current compatibility matrix. Next.js requires
`@solcreek/adapter-creek`.

## Config Detection Order

1. `creek.toml` — explicit Creek config
2. `wrangler.jsonc` / `wrangler.json` / `wrangler.toml` — existing CF config
3. `package.json` — framework auto-detection
4. `index.html` — static site
