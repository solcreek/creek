// format: oxfmt over the repository or the PATHs given. --dry-run lists the
// files it would rewrite; --yes rewrites exactly those.
import { existsSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { capped, EXIT, emit, Failure, plain, printable, type Values } from "../lib/cli.ts";
import { pnpm, REPO, tail } from "../lib/proc.ts";

export async function format(values: Values, paths: string[]): Promise<number> {
  // A PATH is the caller's, relative to where they are; oxfmt runs at the root.
  const targets = paths.map((p) => {
    const abs = resolve(plain("PATH", p));
    if (!existsSync(abs)) throw new Failure(`no such file or directory: ${abs}`);
    const rel = relative(REPO, abs);
    if (rel.startsWith("..") || isAbsolute(rel))
      throw new Failure(`${abs}: outside the repository ${REPO}`);
    return rel || ".";
  });
  const dryRun = Boolean(values["dry-run"]);

  // --list-different exits 1 when it lists something, so judge by output.
  const listed = await pnpm(["exec", "oxfmt", "--list-different", ...targets], { mode: "capture" });
  const files = listed.out
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .sort();
  if (listed.code !== 0 && files.length === 0)
    throw new Failure(`oxfmt failed:\n${tail(listed.err || listed.out)}`);

  if (!dryRun && files.length) {
    const wrote = await pnpm(["exec", "oxfmt", "--write", ...files], { mode: "capture" });
    if (wrote.code !== 0)
      throw new Failure(`oxfmt --write failed:\n${tail(wrote.err || wrote.out)}`);
  }
  const list = capped(files, 0);
  emit(values, { dryRun, changed: files.length > 0, ...list }, () =>
    files.length === 0
      ? "already formatted"
      : [
          `${dryRun ? "would format" : "formatted"} ${files.length} file${files.length === 1 ? "" : "s"}:`,
          ...files.map((f) => `  ${printable(f)}`),
        ].join("\n"),
  );
  return EXIT.ok;
}
