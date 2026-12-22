# creek

Build locally and sign in to publish on Creek Cloud.

[![npm](https://img.shields.io/npm/v/creek?color=blue)](https://www.npmjs.com/package/creek)
[![License](https://img.shields.io/badge/license-Apache%202.0-green)](https://github.com/solcreek/creek/blob/main/LICENSE)

```bash
npx creek dev
```

Creek is the CLI for the [Creek deployment platform](https://creek.dev) -- an open-source, Cloudflare-native alternative to Vercel. Built on [Workers for Platforms](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/).

Also available as `ck` and `crk`.

## Install

```bash
npm install -g creek
```

Or use directly with `npx`:

```bash
npx creek whoami --json
```

## Quick Start

From your app directory, run `creek dev`. When ready to publish, run `creek login` and sign up or sign in using the browser on the same computer. Review the account and authorize CLI access.

```bash
creek whoami --json
creek deploy --prod --dry-run --json
# Check the project and wouldDeploy before publishing.
creek deploy --prod --json
```

## Commands

| Command | Description |
|---------|-------------|
| `creek deploy [dir]` | Deploy project, directory, or repo URL |
| `creek deploy --template <name>` | Clone + build + deploy a named template |
| `creek deploy --dry-run` | Show the deploy plan without executing (agent-safe) |
| `creek projects` | List your projects |
| `creek deployments` | List deployments for a project |
| `creek logs` | Read recent log entries (R2 archive) |
| `creek logs --follow` | Live tail via WebSocket until Ctrl+C |
| `creek logs --outcome exception` | Filter by tail outcome (or `--deployment`, `--branch`, `--level`, `--search`) |
| `creek status` | Show current project status |
| `creek login` | Authenticate with Creek |
| `creek login --browser --json` | Start a first local sign-in with human approval from an agent |
| `creek login --token <key>` | Authenticate in CI/CD (non-interactive) |
| `creek init` | Create `creek.toml` configuration |
| `creek claim <id>` | Reserve a project name without copying data |
| `creek env set <key> <val>` | Set an environment variable |
| `creek env ls` | List environment variables |
| `creek env rm <key>` | Remove an environment variable |
| `creek whoami` | Show current authenticated user |

## Global Flags

Every command supports these flags:

| Flag | Description |
|------|-------------|
| `--json` | Output structured JSON (auto-enabled in non-TTY environments) |
| `--yes` | Skip confirmation prompts (auto-enabled in non-TTY environments) |

## For AI Agents

Read `creek whoami --json`. If it exits 1 with `not_authenticated` and advertises `login.command` as `creek login --browser --json`, a local agent can ask permission to start that command. The user completes signup or login and approves access in their own browser. The agent waits for a single JSON result. The CLI saves the verified key on that computer with your full team permissions and any platform admin access. Never paste passwords or keys into chat.

- If the dashboard cannot confirm delivery, check the CLI result and compare `key.name` in `creek whoami --json` with the displayed key name. Revoke only a confirmed unused key.
- On `cli_config_unreadable`, stop. Check locally that `~/.creek/config.json` is a readable regular file with valid JSON. The CLI refuses symlinks so login and logout cannot replace the link and leave the managed key behind. Never paste the file in chat. When the config is unreadable, using `CREEK_TOKEN` for API requests also requires an explicit `CREEK_API_URL`.
- Recheck `creek whoami --json` and resume the original task. Publishing requires a separate request for production.
- A bare non-interactive `creek login` still fails immediately with `interactive_login_unsupported`. For older versions, run interactive `creek login` in your terminal.
- The callback expires after two minutes. If the browser blocks the direct connection, choose **Open local CLI tab** while the terminal is waiting.
- If the browser shows **Continue with older CLI**, prefer updating the CLI and restarting sign-in. Only the user should approve that fallback. It sends the key in a URL and cannot verify the local listener.
- Verification and cleanup each have a separate 15-second deadline. On `login_timeout` or `cleanup: "unconfirmed"`, check API Keys on the issuing dashboard and revoke any unused CLI key before retrying. For `browser_open_failed`, start a fresh attempt from a local terminal.
- For CI or remote sessions, use the protected environment's `CREEK_TOKEN`. It overrides local authentication even when empty.

### MCP Server

Creek provides a remote MCP server at `mcp.creek.dev` for AI agent integration. See the [MCP documentation](https://creek.dev/docs/mcp) for details.

## Supported Frameworks

Creek auto-detects and configures the build for:

- Next.js
- vinext
- Vite (React, Vue, Svelte, Solid)
- Astro
- SvelteKit
- Nuxt
- TanStack Start
- React Router
- Any static site

## Deployment targets

Use `--prod` for a requested production deployment after signing in. Some clients and installations also support temporary sandbox targets. Never infer availability from a flag or a dry run. If the service reports `sandbox_disabled`, stop and keep the preview local. A preview request never grants permission to publish production.

## Configuration

Create `creek.toml` with `creek init`, or skip it entirely -- Creek works with zero config.

```toml
[project]
name = "my-app"
framework = "vite-react"

[build]
command = "npm run build"
output = "dist"
```

## Links

- [Creek](https://creek.dev) -- Platform homepage
- [Documentation](https://creek.dev/docs) -- Guides and reference
- [GitHub](https://github.com/solcreek/creek) -- Source code
- [MCP Server](https://creek.dev/docs/mcp) -- AI agent integration

## License

Apache 2.0 -- see [LICENSE](https://github.com/solcreek/creek/blob/main/LICENSE).
