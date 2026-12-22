# Creek CLI — Deployment Modes

## Local previews

Start with `creek dev` or the project's dev server and synthetic data. Creek Cloud requires sign-in to publish. Some CLI versions still list `--sandbox` for installations that support temporary environments. On `sandbox_disabled` stop and stay local. Never switch a preview request to production.

## Authenticated production

Follow the [sign-in workflow](workflows.md) and verify the account and project. A local agent may start `creek login --browser --json` only when advertised by `creek whoami --json` and approved by the user. The user completes the browser steps. For remote agents and CI, provide `CREEK_TOKEN` via a protected secret store.

With explicit production approval, check the plan and deploy to the same target. Never rely on `--yes` or sign-in state to select it.

```bash
creek deploy --prod --dry-run --json
creek deploy --prod --json
```

## Project previews and production data

Branch and pull request previews run with project resources, **including the production database**, and variables targeted at `all` or `preview`. They can change production data. Review the code and get approval before publishing a branch preview. Restrict production secrets to the production target in the dashboard. Keep unreviewed code local.

## Remote build via GitHub connection

When the project has a GitHub connection (set up via the dashboard's
`/new` import flow or `/projects/:id/settings`), Creek can deploy the
latest commit on the project's production branch **without** running
the build locally. The control-plane fetches the commit, invokes the
same remote-builder container used by `git push` webhooks, and runs
the full deploy pipeline server-side.

Use this when:
- You want to redeploy from a machine that doesn't have the source
  checked out (fresh CI runner, different laptop, an agent with a
  narrow workspace).
- You want to trigger a deploy without pushing a commit.
- You want CI capability parity with the dashboard "Deploy latest"
  button.

```bash
# Infer the project from creek.toml in cwd
creek deploy --from-github --prod --json

# Or target an explicit project by slug (or UUID)
creek deploy --from-github --project my-app --prod --json
```

The command polls the deployments list until the new row settles on
`active`, `failed`, or `cancelled`, and prints each status transition.
It follows the new row for the triggered commit (`matchedBy: "commit"`),
waiting up to 20 s for it even when other new rows appear first. Only then
does the newest new row stand in, flagged `matchedBy: "newest_row"`,
`commitMatched: false` with `expectedCommitSha` and its `commitSha`: it may
be someone else's deploy, so check it. Every result carries its
`deploymentId`; a failure carries `error`, `message`, `failedStep` and
`errorCode` / `errorHint`. Still in flight after 15 minutes, it returns
`error: "timeout"` with a `creek deployments wait <id> --json` breadcrumb.
Fails fast if the project has no github_connection or the connection's
production branch has no accessible commit.

`--dry-run` is not supported for `--from-github`, `--template`, or
repo-URL deploys.
