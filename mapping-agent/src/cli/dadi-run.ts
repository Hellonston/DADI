#!/usr/bin/env -S npx tsx
// dadi-run: run the operations a mapping left in replay.json (transport "cli" of the integration definition).
//   dadi-run install <run_dir>                         copy replay.json (+ definition, handoff) to sites/<id>/
//   dadi-run list [--site id]                          sites and operations installed
//   echo '{"input":"x"}' | dadi-run run --site id --op act_N   run one operation (JSON in stdin, JSON out)
//   dadi-run verify --site id [--ops a,b] [--allow-writes] [--browser]
// Credential: DADI_<SITE>_SECRET="user:password" (env or .env), or DADI_USER/DADI_PASS. Never stored by dadi-run.
import { loadEnv } from "../core/envfile.js";
import { Failure, credentials, findReplay, install, list, runOp, stateDir, verify } from "../runner/runner.js";
import { parseArgs, str } from "./args.js";

const readStdin = async () => {
  if (process.stdin.isTTY) return "";
  let d = "";
  for await (const c of process.stdin) d += c;
  return d;
};

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const { opts, pos } = parseArgs(rest, ["allowWrites", "browser"]);
  loadEnv(); // DADI_<SITE>_SECRET can live in .env
  const print = (o: unknown, indent?: number) => process.stdout.write(JSON.stringify(o, null, indent) + "\n");
  try {
    if (cmd === "run") {
      if (!str(opts.site) || !str(opts.op)) throw new Failure("usage: dadi-run run --site <id> --op <act_N|name> [--replay f] < input.json");
      const [replay, sdir] = findReplay(str(opts.site)!, str(opts.replay));
      const raw = await readStdin();
      const given = raw.trim() ? JSON.parse(raw) : {};
      const [user, pwd] = credentials(replay);
      print(await runOp(replay, str(opts.op)!, given, user, pwd, stateDir(sdir)));
      return 0;
    }
    if (cmd === "list") {
      print(list(str(opts.site)), 2);
      return 0;
    }
    if (cmd === "install") {
      if (!pos[0]) throw new Failure("usage: dadi-run install <run_dir>");
      print(install(pos[0]));
      return 0;
    }
    if (cmd === "verify") {
      if (!str(opts.site)) throw new Failure("usage: dadi-run verify --site <id> [--ops a,b] [--allow-writes] [--browser]");
      const { summary, ok } = await verify(str(opts.site)!, { replay: str(opts.replay), ops: str(opts.ops),
        allowWrites: !!opts.allowWrites, browser: !!opts.browser });
      print(summary, 2);
      return ok ? 0 : 3;
    }
    process.stderr.write("usage: dadi-run {run|list|verify|install} ...\n");
    return 2;
  } catch (ex: any) {
    if (!(ex instanceof Failure)) throw ex;
    print({ ok: false, error: ex.message });
    process.stderr.write(`dadi-run: ${ex.message}\n`);
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
