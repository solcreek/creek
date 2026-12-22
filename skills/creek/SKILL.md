---
name: creek
description: Deploy, configure, and troubleshoot Creek projects via the CLI and MCP. Use when the user wants to deploy to Creek, debug a failed `creek deploy`, manage databases/storage/cache, or verify a preview URL.
---

# Creek

Creek deploys full-stack apps to Cloudflare Workers. Prefer the CLI. For Creek Cloud, use a local preview first and require sign-in plus an explicit production request before publishing with `--prod`. Never use `--yes` alone to choose a target.

## Discover commands

```bash
creek --help --json                    # full command tree (args, enum, aliases, dryRun, destructive)
creek deploy --help --json             # one command
creek env set --help --json            # nested subcommand
```

Do not scrape human `--help`. `destructive: true` means running the command may delete or overwrite existing data or change what is live: confirm with the user first. `dryRun: true` means it accepts `--dry-run` (not every destructive command does, and some additive ones do). An arg's `enum` lists the only values it accepts. A command reachable under another name lists it in `aliases` (`env rm` has `unset`).

## Sign up and publish on Creek Cloud

Build and preview locally until the user asks to publish. A request for a preview never authorizes a production release.

1. Check `creek whoami --json`. Only `not_authenticated` with no existing credentials is a first sign-in. Stop on invalid credentials or a `CREEK_TOKEN` override.
2. If the CLI advertises `login.command` as `creek login --browser --json` and you share the user's desktop, explain that connecting saves a key locally with the user’s full team permissions, including production deployment, deletion and any platform admin access. With their agreement, run that exact command once. The user signs up or signs in and approves in their browser. Do not operate the form or ask for credentials in chat.
3. Older CLI or browser unavailable? The user runs `creek login` in a terminal on the same machine. In remote jobs, use the runner's secret store for `CREEK_TOKEN`. On timeout, stop. If cleanup is unconfirmed, have the user review and revoke the unused CLI key in the dashboard before retrying.
4. Recheck `creek whoami --json`, then resume the original request with its original scope. Check project and permissions before a write.

For an explicit production request:

```bash
creek doctor --auth --prod --json
creek deploy --prod --dry-run --json  # check project, target and wouldDeploy
creek deploy --prod --json
creek verify <url> --json --contains "unique markup from the app"
```

Treat sandbox availability as deployment-specific. On `sandbox_disabled` stop. Never fall back to production or retry through another interface.

`creek deploy --prod` waits up to 2 minutes for the deploy to finish. `--wait 15m` (or `900s`, `1h`, bare ms; clamped to 1s–60m) waits longer. `error: "timeout"` means the **CLI** stopped waiting, not that the deploy failed — it may still be running and go live.

## Follow a deploy to its result (one id)

Every `creek deploy --json` result names what it created: `deploymentId` (production, `--from-github`, cache hit, failure, timeout) or `sandboxId` (sandbox). Follow it with that id, never by redeploying:

```bash
creek deployments wait <deploymentId> --json   # until active / failed / cancelled (default --timeout 2m)
creek deployments get <deploymentId> --json    # one read: status, final, failedStep, errorCode, url, commitSha, branch
creek status <id> --json                       # deployment or sandbox id; `type` says which
creek deployments logs <deploymentId> --json   # why it failed
```

- `wait` exits 0 when `active`; 1 with `deployment_failed` (`failedStep`, `errorCode`, `errorHint`) or `deployment_cancelled`; 1 with `error: "timeout"`, `retryable: true` and the last `status` when still running — run the same `wait` again.
- On a deploy `timeout`, the first breadcrumb is that `wait` command, `--project` included when needed. Paste it.
- Ids: the full uuid or the 8-char short id (short ids match the newest 20 deployments). The fields match the MCP `get_deployment` / `wait_for_deployment` tools (`final` is the same as `terminal`).

## Do not

- Do not run a bare `creek deploy` in an agent or CI. Confirm the target and use its explicit flag.
- Do not treat a deploy `timeout` as a failure and redeploy blindly. Run `creek deployments wait <deploymentId> --json` with the id from the result.
- Do not re-run a sandbox deploy whose failure carries `sandboxId`: check `creek status <sandboxId> --json`. Re-run only when the result says `retryable: true`.
- Do not treat dry-run `wouldDeploy: true` as a license to omit the flags in `nextStep`.
- Do not use a branch (preview) deploy of a project to try unreviewed code: it runs with the project's production database and every env var not marked `--target production`. Use a local preview with synthetic data. See `references/deployment-modes.md`.
- Do not assert the entire HTML document after a sandbox deploy — Creek injects a banner script. Assert **your** markup with `--contains`.
- Do not POST to `sandbox-api.creek.dev` yourself. Some egress IPs get Cloudflare 1010. Use the CLI or MCP.
- Production deploy on MCP is `deploy_prod` (GitHub connection, same as `creek deploy --from-github --prod`). It returns as soon as the build is dispatched, with a `deploymentId` — pass it to `wait_for_deployment` (or `get_deployment`), and on `deployment_failed` read `get_build_log`. If `deploymentId` is `null`, find the newest row for its `commitSha` with `list_deployments`. Rollback is `rollback`. Project listing/status/env: `list_projects`, `get_status`, `env_ls`, `env_set`, `env_rm`.
- Bare `creek login` in a non-TTY returns `interactive_login_unsupported`. Browser signup requires the same computer as the CLI.
- `CREEK_TOKEN` wins over the key `creek login` saved. `creek whoami --json` reports `tokenSource` and the key in use (`kind`, `team`, `effectiveScopes`, `expiresAt`); check `effectiveScopes` before a write. A key cannot mint or list keys (`creek keys ls`/`create` → `session_required`; use the dashboard). `creek logout --revoke --json` revokes the active key and is safe to re-run; with `CREEK_TOKEN` and a different saved key it answers `ambiguous_credentials` with the two commands to pick from. A key saved by `creek login` is bound to that API: every command refuses to send it elsewhere (`api_mismatch`); a key saved by an older CLI is unbound (`whoami` `keyBinding: "unbound"`) until you log in again. See `references/commands.md#api-keys`.
- Mutating commands (`rollback`, `env set`/`rm`, `domains rm`, `db delete`, `storage delete`, `cache delete`) accept `--dry-run --json`. Follow `nextStep`; do not strip flags.
- Do not retry an `unknown_flag` error by dropping `--dry-run`. That flag was not a preview — older CLIs silently ignored it and executed the mutation. Use `--help --json` (`dryRun: true` means `--dry-run` exists).
- `creek rollback` without an id skips synthetic `triggerType=rollback` rows. Prefer the id from `creek rollback --dry-run --json` / `list_deployments`.

## MCP (https://mcp.creek.dev)

Where sandbox support is enabled: `deploy` (file map → preview URL + `proof`), `deploy_demo`, `deploy_status`, `deploy_delete`.

Every MCP tool answers JSON: `{ ok: true, … }` or `{ ok: false, error, message, … }`. Branch on `error`. `api_unreachable` carries `retryable` — retry only when it is `true`. A sandbox failure after creation (`timeout`, `deploy_failed`, `verify_failed`) carries `sandboxId`: call `deploy_status` with it, do not deploy again.

Authenticated tools (`whoami` — the key in use, read-only; `list_projects`, `get_status`, `env_ls`, `env_set`, `env_rm`, `deploy_prod`, `list_deployments`, `get_deployment`, `wait_for_deployment`, `rollback`, `get_build_log`, resource CRUD, `query_database`): send the key on the **HTTP request**, not as a tool argument:

```json
{ "mcpServers": { "creek": { "url": "https://mcp.creek.dev", "headers": { "Authorization": "Bearer <CREEK_TOKEN>" } } } }
```

Do not pass `apiKey` to tools. Prefer the CLI (`creek db`, `creek deployments logs`) when you have a shell.

MCP `deploy` JSON includes `proof` (GET of the preview URL). If `proof.ok` is false, treat the deploy as unverified even if `url` is present.

`creek deploy --prod --json` also attaches `proof`. 2xx and 3xx count as live (a 302 to a login page is still a live site).

## References

Read only what the task needs:

- `references/commands.md` — full CLI table
- `references/workflows.md` — first deploy / rollback / domain
- `references/deployment-modes.md` — sandbox vs production vs GitHub
- `references/diagnosis.md` — failed deploy runbook + CK-* codes
- `references/observability.md` — runtime logs vs build logs
- `references/resources.md` — `creek db` / attach / portable schema split
- `references/creek-toml.md` — config schema
- `references/github-setup.md` — GitHub app + `--from-github`
