"use client";

import { useState, useMemo, useSyncExternalStore } from "react";

interface ParsedRepo {
  owner: string;
  repo: string;
  full: string;
  /** Optional branch from either a tree/{branch}/ URL or an explicit ?branch= param. */
  branch: string | null;
  /** Optional subpath from either a tree/{branch}/{path} URL or an explicit ?path= param. */
  path: string | null;
}

function parseRepoFromUrl(searchParams: string): ParsedRepo | null {
  const params = new URLSearchParams(searchParams);
  // Accept both `?repo=` (Creek native) and `?url=` (CF / Vercel / Netlify
  // convention) so "Deploy to Creek" buttons can use the same URL shape as
  // every other deploy button badge template authors are already embedding.
  const raw = params.get("repo") || params.get("url");
  if (!raw) return null;

  // Explicit ?branch= / ?path= override whatever is in the raw repo URL.
  // /deploy/[...slug] passes these alongside the full GitHub tree URL so
  // we don't have to do fragile URL parsing on the client.
  const explicitBranch = params.get("branch");
  const explicitPath = params.get("path");

  const cleaned = raw
    // Short-form prefixes — match the CLI's gh:/gl:/bb: shorthand so the
    // same short URL works in both CLI args and deploy-button URLs.
    .replace(/^gh:/, "")
    .replace(/^github:/, "")
    .replace(/^gl:/, "gitlab.com/")
    .replace(/^gitlab:/, "gitlab.com/")
    .replace(/^bb:/, "bitbucket.org/")
    .replace(/^bitbucket:/, "bitbucket.org/")
    .replace(/^https?:\/\//, "")
    .replace(/^github\.com\//, "")
    .replace(/\.git$/, "");

  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length < 2) return null;

  // If the first segment is a provider host (from gl:/bb: expansion above),
  // strip it and keep owner/repo.
  let offset = 0;
  if (parts[0] === "gitlab.com" || parts[0] === "bitbucket.org") {
    if (parts.length < 3) return null;
    offset = 1;
  }
  const owner = parts[offset];
  const repo = parts[offset + 1];

  // Extract branch / path from a GitHub-style /tree/{branch}/{path...}
  // tail if present in the raw URL. Explicit query params take precedence.
  let urlBranch: string | null = null;
  let urlPath: string | null = null;
  if (parts[offset + 2] === "tree" && parts[offset + 3]) {
    urlBranch = parts[offset + 3];
    const tail = parts.slice(offset + 4);
    urlPath = tail.length > 0 ? tail.join("/") : null;
  }

  return {
    owner,
    repo,
    full: `https://github.com/${owner}/${repo}`,
    branch: explicitBranch ?? urlBranch,
    path: explicitPath ?? urlPath,
  };
}

function parseTemplateFromUrl(searchParams: string): {
  template: string;
  data: Record<string, string>;
} | null {
  const params = new URLSearchParams(searchParams);
  const template = params.get("template");
  if (!template) return null;

  const data: Record<string, string> = {};
  params.forEach((value, key) => {
    if (key !== "template") data[key] = value;
  });

  return { template, data };
}

function buildTemplateCommand(template: string): string {
  return `npx create-creek-app my-app --template ${template}`;
}

// The query string never changes while this page is mounted, so there is
// nothing to subscribe to; the server snapshot is null until hydration.
function subscribeToLocation() {
  return () => {};
}
function getLocationSearch() {
  return window.location.search;
}
function getServerLocationSearch(): string | null {
  return null;
}

export default function DeployForm() {
  const search = useSyncExternalStore(
    subscribeToLocation,
    getLocationSearch,
    getServerLocationSearch,
  );
  const mounted = search !== null;
  const repoInfo = useMemo(() => (search === null ? null : parseRepoFromUrl(search)), [search]);
  const templateInfo = useMemo(
    () => (search === null || repoInfo ? null : parseTemplateFromUrl(search)),
    [search, repoInfo],
  );
  const [copied, setCopied] = useState(false);

  // SSR: show minimal loading shell. Client JS takes over after mount.
  if (!mounted) {
    return (
      <div className="min-h-screen bg-[#0a0a0a] text-[#e5e5e5] flex flex-col">
        <nav className="border-b border-[#222] bg-[#0a0a0a]/80 backdrop-blur-lg">
          <div className="mx-auto max-w-2xl flex items-center justify-between px-6 h-14">
            <a
              href="/"
              className="inline-flex items-center gap-1.5 text-base font-medium tracking-tight leading-none"
            >
              <span aria-hidden="true" className="text-[1.05em] -translate-y-[0.5px]">
                ⬡
              </span>
              <span className="font-brand">Creek</span>
            </a>
            <div className="flex items-center gap-6 text-sm text-[#888]">
              <a href="/docs" className="hover:text-[#e5e5e5] transition-colors">
                Docs
              </a>
              <a href="/pricing" className="hover:text-[#e5e5e5] transition-colors">
                Pricing
              </a>
            </div>
          </div>
        </nav>
        <main className="flex-1 flex items-center justify-center px-6">
          <div className="text-[#555] text-sm">Loading...</div>
        </main>
      </div>
    );
  }

  // CLI command preview — include /tree/{branch}/{path} tail when
  // present so users who copy it get an identical deploy via the CLI.
  const cliRepoArg = repoInfo
    ? repoInfo.path
      ? `${repoInfo.full}/tree/${repoInfo.branch ?? "main"}/${repoInfo.path}`
      : repoInfo.branch
        ? `${repoInfo.full}/tree/${repoInfo.branch}`
        : repoInfo.full
    : null;

  const command = cliRepoArg
    ? `npx creek login && npx creek deploy ${cliRepoArg} --prod`
    : templateInfo
      ? buildTemplateCommand(templateInfo.template)
      : "npx creek login && npx creek deploy --prod";

  const handleCopy = () => {
    navigator.clipboard.writeText(command);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="min-h-screen bg-[#0a0a0a] text-[#e5e5e5] flex flex-col">
      {/* Nav */}
      <nav className="border-b border-[#222] bg-[#0a0a0a]/80 backdrop-blur-lg">
        <div className="mx-auto max-w-2xl flex items-center justify-between px-6 h-14">
          <a
            href="/"
            className="inline-flex items-center gap-1.5 text-base font-medium tracking-tight leading-none"
          >
            <span aria-hidden="true" className="text-[1.05em] -translate-y-[0.5px]">
              ⬡
            </span>
            <span className="font-brand">Creek</span>
          </a>
          <div className="flex items-center gap-6 text-sm text-[#888]">
            <a href="/docs" className="hover:text-[#e5e5e5] transition-colors">
              Docs
            </a>
            <a href="/pricing" className="hover:text-[#e5e5e5] transition-colors">
              Pricing
            </a>
          </div>
        </div>
      </nav>

      {/* Content */}
      <main className="flex-1 flex items-center justify-center px-6">
        <div className="max-w-lg w-full text-center">
          {repoInfo ? (
            <>
              <div className="mb-6">
                <p className="text-xs font-mono text-[#888] mb-2">Deploy to Creek</p>
                <h1 className="text-2xl font-semibold tracking-tight inline-flex items-baseline gap-1.5">
                  <a
                    href={repoInfo.full}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="group inline-flex items-baseline gap-1.5 hover:text-[#60d0e0] transition-colors"
                    aria-label={`View ${repoInfo.owner}/${repoInfo.repo} on GitHub`}
                    title="View on GitHub"
                  >
                    {repoInfo.owner}/{repoInfo.repo}
                    <span className="text-sm text-[#555] group-hover:text-[#60d0e0] transition-colors">
                      ↗
                    </span>
                  </a>
                </h1>
              </div>

              <SignInDeployActions command={command} copied={copied} onCopy={handleCopy} />
            </>
          ) : templateInfo ? (
            <>
              <div className="mb-6">
                <p className="text-xs font-mono text-[#888] mb-2">Deploy template</p>
                <h1 className="text-2xl font-semibold tracking-tight">{templateInfo.template}</h1>
              </div>

              {Object.keys(templateInfo.data).length > 0 && (
                <div className="rounded-xl border border-[#222] bg-[#111] p-4 text-left mb-6">
                  <p className="text-xs text-[#888] font-mono mb-2">Custom parameters:</p>
                  <div className="space-y-1">
                    {Object.entries(templateInfo.data).map(([key, value]) => (
                      <div key={key} className="flex items-center gap-2 text-sm font-mono">
                        <span className="text-[#888]">{key}:</span>
                        <span className="text-[#e5e5e5]">{value}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <SignInDeployActions command={command} copied={copied} onCopy={handleCopy} />
            </>
          ) : (
            <>
              <h1 className="text-2xl font-semibold tracking-tight mb-4">Deploy to Creek</h1>
              <p className="text-[#888] mb-6">
                Sign in to deploy your repository to the edge in seconds.
              </p>
              <SignInDeployActions command={command} copied={copied} onCopy={handleCopy} />
              <p className="mt-4 text-xs text-[#555]">
                Or add a deploy button to your README —{" "}
                <a
                  href="/docs/cli#deploy-to-creek-button"
                  className="text-[#60d0e0]/60 hover:text-[#60d0e0]"
                >
                  see docs
                </a>
              </p>
            </>
          )}
        </div>
      </main>
    </div>
  );
}

function SignInDeployActions({
  command,
  copied,
  onCopy,
}: {
  command: string;
  copied: boolean;
  onCopy: () => void;
}) {
  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-[#222] bg-[#111] p-4 text-sm text-[#a3a3a3]">
        Anonymous sandbox deploys have been disabled. Sign in to your Creek account to deploy.
      </div>

      <a
        href="https://app.creek.dev/login"
        className="block w-full py-3 px-6 rounded-xl bg-[#38bdf8] text-[#0a0a0a] font-semibold text-sm hover:bg-[#60d0e0] transition-colors"
      >
        Sign in to deploy →
      </a>

      <CommandCard command={command} copied={copied} onCopy={onCopy} />
    </div>
  );
}

function CommandCard({
  command,
  copied,
  onCopy,
}: {
  command: string;
  copied: boolean;
  onCopy: () => void;
}) {
  return (
    <div className="rounded-xl border border-[#222] bg-[#111] p-4">
      <p className="text-xs text-[#888] font-mono mb-2">Or deploy via CLI:</p>
      <button
        onClick={onCopy}
        className="w-full group flex items-center justify-between rounded-lg border border-[#2a2a2a] bg-[#0a0a0a] px-4 py-3 font-mono text-sm text-[#888] cursor-pointer hover:border-[#60d0e0]/30 transition-colors"
      >
        <span className="truncate text-left">
          <span className="text-[#555]">$ </span>
          <span className="text-[#e5e5e5]">{command}</span>
        </span>
        <span className="text-xs text-[#555] group-hover:text-[#60d0e0]/60 transition-colors ml-3 shrink-0">
          {copied ? "Copied!" : "Copy"}
        </span>
      </button>
    </div>
  );
}
