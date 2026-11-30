import { parseArgs, styleText } from "node:util";
import {
  Busy,
  type Command,
  EXIT,
  EXIT_NOTES,
  Failure,
  HOME_VAR,
  LIMIT,
  NAME,
  type Option,
  STEPS,
  UsageError,
  THEMES,
  VIEWPORTS,
} from "./lib/cli.ts";

const VERSION = "0.1.0";
const SUMMARY =
  "Creek's development commands: tests, CI gate, screenshots, formal model, local Creek";

const COMMON: Record<string, Option> = {
  json: { type: "boolean", description: "print one JSON document on stdout" },
  help: { type: "boolean", short: "h", description: "show this help" },
};
const MUTATING: Record<string, Option> = {
  "dry-run": { type: "boolean", description: "show what would change; change nothing" },
  yes: { type: "boolean", description: "apply the change" },
};

// Each command's body is imported when it runs, so --help never pays for it
// (rubric P1).
const commands: Command[] = [
  {
    name: "doctor",
    summary: "check the toolchain and the install this checkout needs",
    args: [],
    examples: [`${NAME} doctor`, `${NAME} doctor --json`],
    mutates: false,
    options: {},
    run: async (v) => (await import("./commands/doctor.ts")).doctor(v),
  },
  {
    name: "test",
    summary:
      "run the test suite (vitest, every package and the dashboard), or the tests matching FILTER",
    args: [{ name: "FILTER", required: false, variadic: true }],
    examples: [`${NAME} test packages/cli/src/dev`, `${NAME} test --repeat 4 --json`],
    mutates: false,
    options: {
      repeat: {
        type: "string",
        value: "N",
        default: "1",
        description: "run it N times and count each test's failures (finds flaky tests)",
      },
      limit: { ...LIMIT, description: "list at most N failing tests; 0 for all" },
    },
    run: async (v, a) => (await import("./commands/test.ts")).test(v, a),
  },
  {
    name: "check",
    summary: `run the CI gate: ${STEPS.join(", ")}; or only the named STEPs. Stops at the first failure`,
    args: [{ name: "STEP", required: false, variadic: true }],
    examples: [`${NAME} check`, `${NAME} check typecheck test --json`],
    mutates: false,
    options: {},
    run: async (v, a) => (await import("./commands/check.ts")).check(v, a),
  },
  {
    name: "format",
    summary: "format the repository (oxfmt), or only PATHs",
    args: [{ name: "PATH", required: false, variadic: true }],
    examples: [`${NAME} format --dry-run`, `${NAME} format apps/dashboard --yes --json`],
    mutates: true,
    options: {},
    run: async (v, a) => (await import("./commands/format.ts")).format(v, a),
  },
  {
    name: "shots",
    summary: "screenshot every dashboard page against a disposable local Creek with sample data",
    args: [],
    examples: [
      `${NAME} shots`,
      `${NAME} shots --viewports mobile --json`,
      `${NAME} shots --themes dark,light --json`,
    ],
    mutates: false,
    options: {
      viewports: {
        type: "string",
        value: "LIST",
        default: VIEWPORTS.join(","),
        description: `which viewports: ${VIEWPORTS.join(", ")}`,
      },
      themes: {
        type: "string",
        value: "LIST",
        default: "dark",
        description: `which colour schemes the browser reports: ${THEMES.join(", ")} (light lands in <viewport>-light)`,
      },
    },
    run: async (v) => (await import("./commands/shots.ts")).shots(v),
  },
  {
    name: "model",
    summary:
      "model-check production serving (formal/production-serving) and whether the model is in step with the code",
    args: [],
    examples: [`${NAME} model`, `${NAME} model --json`],
    mutates: false,
    options: {},
    run: async (v) => (await import("./commands/model.ts")).model(v),
  },
  {
    name: "up",
    summary:
      "start a local Creek (control plane, optionally the dashboard) that stays up until down",
    args: [{ name: "NAME", required: false, default: "default" }],
    examples: [`${NAME} up --dry-run`, `${NAME} up --dashboard --seed --yes --json`],
    mutates: true,
    options: {
      dashboard: { type: "boolean", description: "also start the dashboard (Vite) against it" },
      seed: {
        type: "boolean",
        description: "sign up an account and add sample projects through the CLI",
      },
    },
    run: async (v, a) => (await import("./commands/stack.ts")).up(v, a),
  },
  {
    name: "down",
    summary: "stop a local Creek that up started, and delete its data",
    args: [{ name: "NAME", required: false, default: "default" }],
    examples: [`${NAME} down --dry-run`, `${NAME} down --yes --json`],
    mutates: true,
    options: {},
    run: async (v, a) => (await import("./commands/stack.ts")).down(v, a),
  },
  {
    name: "cli",
    summary:
      "run this checkout's creek CLI against a local Creek (its API, its account's key, a HOME of its own); its output and exit code pass through",
    args: [{ name: "ARGS", required: true, variadic: true }],
    examples: [`${NAME} cli -- whoami --json`, `${NAME} cli --run demo -- deployments list --json`],
    mutates: false,
    options: {
      run: {
        type: "string",
        value: "NAME",
        default: "default",
        description: "which local Creek (up's NAME)",
      },
    },
    run: async (v, a) => (await import("./commands/stack.ts")).cli(v, a),
  },
  {
    name: "status",
    summary: "list the local Creeks up started, and whether each is still running",
    args: [],
    examples: [`${NAME} status`, `${NAME} status --json`],
    mutates: false,
    options: { limit: LIMIT },
    run: async (v) => (await import("./commands/stack.ts")).status(v),
  },
  {
    name: "prod-project",
    summary:
      "read production for one project: team, owners and admins, production URL, newest deployments, domains (read-only, your Cloudflare login)",
    args: [{ name: "SLUG", required: true }],
    examples: [`${NAME} prod-project my-site --json`],
    mutates: false,
    options: {},
    run: async (v, a) => (await import("./commands/prod.ts")).prodProject(v, a),
  },
  {
    name: "prod-sql",
    summary:
      "run one read-only query on production's database (creek-db); SQLite must judge it read-only before it is sent, and tables holding credentials (account, session, apikey, …) cannot be named",
    args: [{ name: "SQL", required: true, variadic: true }],
    examples: [
      `${NAME} prod-sql "SELECT slug, plan FROM organization ORDER BY createdAt DESC" --json`,
      `${NAME} prod-sql --limit 0 -- "SELECT status, count(*) AS n FROM deployment GROUP BY status"`,
    ],
    mutates: false,
    options: { limit: LIMIT },
    run: async (v, a) => (await import("./commands/prod.ts")).prodSql(v, a),
  },
  {
    name: "describe",
    summary: "print every command, flag and exit code as JSON",
    args: [],
    examples: [`${NAME} describe`],
    mutates: false,
    options: {},
    run() {
      console.log(JSON.stringify(describe(), null, 2));
      return EXIT.ok;
    },
  },
];

const optionsOf = (c: Command) => ({ ...c.options, ...(c.mutates ? MUTATING : {}), ...COMMON });
const argUsage = (a: Command["args"][number]) => {
  const name = a.variadic ? `${a.name}...` : a.name;
  return a.required ? name : `[${name}]`;
};
const usageOf = (c: Command) => [NAME, c.name, ...c.args.map(argUsage), "[options]"].join(" ");
const bold = (s: string) => styleText("bold", s, { stream: process.stdout });

function exitCodes(): string[] {
  return [
    `Exit codes: ${Object.entries(EXIT)
      .map(([k, v]) => `${v} ${k}`)
      .join(", ")}`,
    ...wrap(`5 failing: ${EXIT_NOTES.failing}`, "  "),
  ];
}

// Wrapped so help fits 100 columns (rubric D2).
function wrap(text: string, indent: string, width = 98): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && indent.length + line.length + 1 + word.length > width) {
      lines.push(indent + line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(indent + line);
  return lines;
}

function help(): string {
  return [
    `${NAME}: ${SUMMARY}`,
    "",
    `${bold("Usage:")} ${NAME} COMMAND [options]`,
    "",
    bold("Commands:"),
    ...commands.flatMap((c) => [
      `  ${usageOf(c).slice(NAME.length + 1)}`,
      ...wrap(`${c.summary}${c.mutates ? " (changes things)" : ""}`, "      "),
    ]),
    "",
    `Run '${NAME} COMMAND --help' for a command's options and examples,`,
    `or '${NAME} describe' for all of it as JSON.`,
    "",
    `Cache and state live under ~/.cache/creek-dev and ~/.local/state/creek-dev (XDG);`,
    `${HOME_VAR} moves both.`,
    "",
    ...exitCodes(),
  ].join("\n");
}

function commandHelp(c: Command): string {
  const rows = Object.entries(optionsOf(c)).map(([k, o]) => [
    `${o.short ? `-${o.short}, ` : "    "}--${k}${o.type === "string" ? ` ${o.value ?? "VALUE"}` : ""}`,
    o.description + (o.default === undefined ? "" : ` (default ${o.default})`),
  ]);
  const width = Math.max(...rows.map(([flag]) => flag.length));
  return [
    `${bold("Usage:")} ${usageOf(c)}`,
    "",
    ...wrap(`${c.summary[0].toUpperCase()}${c.summary.slice(1)}.`, ""),
    ...(c.mutates ? ["Changes things: pass --dry-run to preview, --yes to apply."] : []),
    ...c.args
      .filter((a) => a.default !== undefined)
      .map((a) => `${a.name} defaults to "${a.default}".`),
    "",
    bold("Options:"),
    ...rows.flatMap(([flag, text]) => {
      const [first, ...more] = wrap(text, "", 96 - width);
      return [
        `  ${flag.padEnd(width)}  ${first}`,
        ...more.map((m) => `  ${" ".repeat(width)}  ${m}`),
      ];
    }),
    "",
    bold("Examples:"),
    ...c.examples.map((e) => `  ${e}`),
    "",
    ...exitCodes(),
  ].join("\n");
}

// The same definitions as --help, as data (rubric A10).
function flagList(options: Record<string, Option>) {
  return Object.entries(options).map(([name, o]) => ({
    name,
    short: o.short ?? null,
    type: o.type === "boolean" ? "boolean" : o.value === "N" ? "integer" : "string",
    default: o.default ?? null,
    description: o.description,
  }));
}

function describe() {
  return {
    name: NAME,
    version: VERSION,
    summary: SUMMARY,
    exitCodes: EXIT,
    flags: flagList({
      json: COMMON.json,
      help: COMMON.help,
      version: { type: "boolean", description: "print the version" },
    }),
    commands: commands.map((c) => ({
      name: c.name,
      summary: c.summary,
      usage: usageOf(c),
      mutates: c.mutates,
      args: c.args.map((a) => ({ name: a.name, required: a.required, default: a.default ?? null })),
      flags: flagList(optionsOf(c)),
      examples: c.examples,
      commands: [],
    })),
  };
}

async function main(args: string[]): Promise<number> {
  let argv = args;
  // --json is global: `./dev --json doctor`.
  if (argv[0] === "--json" && argv.length > 1) argv = [argv[1], "--json", ...argv.slice(2)];
  const [first, ...rest] = argv;
  if (first === undefined || first === "-h" || first === "--help" || first === "help") {
    if (first === "help" && rest.length === 1) argv = [rest[0], "--help"];
    else {
      if (rest.length > 0) throw new UsageError(`${first} takes at most one command`);
      console.log(help());
      return EXIT.ok;
    }
  }
  return dispatch(argv);
}

async function dispatch([first, ...rest]: string[]): Promise<number> {
  if (first === "--version") {
    if (rest.length > 0) throw new UsageError("--version takes no arguments");
    console.log(`dev ${VERSION}`);
    return EXIT.ok;
  }
  const command = commands.find((c) => c.name === first);
  if (!command)
    throw new UsageError(`unknown ${first.startsWith("-") ? "flag" : "command"} "${first}"`);
  const options = optionsOf(command);
  let parsed;
  try {
    parsed = parseArgs({ args: rest, options, strict: true, allowPositionals: true });
  } catch (e) {
    // An unknown flag and friends: a usage error, folded to one line.
    throw new UsageError((e as Error).message.split("\n")[0]);
  }
  const { values, positionals } = parsed;
  // Help before anything else the command does (rubric S1).
  if (values.help) {
    console.log(commandHelp(command));
    return EXIT.ok;
  }
  const required = command.args.filter((a) => a.required).length;
  const variadic = command.args.at(-1)?.variadic ?? false;
  if (positionals.length < required || (!variadic && positionals.length > command.args.length)) {
    const want = command.args.map(argUsage).join(" ") || "no arguments";
    throw new UsageError(`${command.name} takes ${want}; got ${positionals.length}`);
  }
  for (const [k, o] of Object.entries(options)) {
    if (values[k] === undefined && o.default !== undefined) values[k] = o.default;
    if (o.value === "N" && values[k] !== undefined && !/^\d+$/.test(String(values[k])))
      throw new UsageError(`--${k} takes a whole number, got "${values[k]}"`);
  }
  if (command.mutates && Boolean(values["dry-run"]) === Boolean(values.yes))
    throw new UsageError(
      `${command.name} changes things: pass --dry-run to preview, or --yes to apply (one of them)`,
    );
  return command.run(values, positionals);
}

const argv = process.argv.slice(2);
// Ctrl-C: stop the programs this run started, then exit 130 (rubric E5).
// proc.ts is loaded only when a command runs one, so this costs --help nothing.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    const { stopAll } = await import("./lib/proc.ts");
    await stopAll();
    process.exit(signal === "SIGINT" ? 130 : 143);
  });
}
try {
  process.exitCode = await main(argv);
} catch (e) {
  const usage = e instanceof UsageError;
  const busy = e instanceof Busy;
  const message = e instanceof Error ? e.message : String(e);
  // A Failure is expected and its message is enough; anything else is a bug.
  if (!(usage || busy || e instanceof Failure) && e instanceof Error && e.stack)
    console.error(e.stack);
  console.error(`dev: ${message}`);
  if (usage) console.error(`Run '${NAME} --help' for usage.`);
  // Under --json a failure is JSON too (rubric A5).
  if (argv.includes("--json")) console.log(JSON.stringify({ error: message, usage }));
  process.exitCode = usage ? EXIT.usage : busy ? EXIT.busy : EXIT.failed;
}
