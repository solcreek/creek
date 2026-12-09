# GitHub Auto-Deploy Setup

For push-to-deploy + PR previews, the user installs the **Creek
Deploy** GitHub App and connects a repository to a Creek project:

1. Start from the Creek dashboard (**New Project → Continue with GitHub**, or
   an existing project's **Settings → GitHub Connection → Install Creek Deploy on
   GitHub**), which redirects to GitHub with a single-use setup token.
2. Install the **Creek Deploy** GitHub App on the account or organization that
   owns the repo. GitHub redirects back to
   `https://app.creek.dev/github/setup?installation_id=...&state=...`; confirm the
   prompt to attach the installation to the current team and list its
   repositories.
3. Either import a new project from the dashboard's New Project →
   Import Git Repository flow, or connect an existing project from
   its Settings → GitHub Connection section.
4. Pushes to the project's production branch trigger a full build +
   deploy; pull requests trigger a preview deployment and post a
   commit status with the preview URL.
5. `creek deploy --from-github --prod --json [--project <slug>]` can
   trigger the same flow for the latest commit on demand (no push
   required). See `references/deployment-modes.md` for when to reach
   for this. Non-interactive runs still need `--prod` (or `--sandbox`).
