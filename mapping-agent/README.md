# DADI mapping agent (TypeScript on Mastra)

The DADI mapping, rewritten in TypeScript on [Mastra](https://mastra.ai). It does what `mapping/` (Python) does and
writes the same files byte for byte where it matters (`npm test` checks it against the Python mapper), plus a Mastra
agent that drives the whole job from a link and a task.

Three layers, each with one job:

| Layer | What decides | Where |
|---|---|---|
| Universal rules | noise (static, trackers, anti-bot, beacons, language switches), ids, page state, login, dependencies | `src/core/universal.ts`, `src/core/mapper.ts` |
| Decisions API | per request: role, real verb, business action, critical (`gpt-6-luna`; Jev as the alternative) | `src/core/deciders.ts` |
| Mapping agent (brain) | what to run next: which business actions the task implies, explore again or not, verify | `src/mastra/` (`openai/gpt-6.2-sol`, reasoning effort medium) |

Nothing in the code is specific to one site: the agent chooses what to run, never how a site works.

## Setup (Mac or Linux, Node 20+)

```bash
cd mapping-agent
npm install
npx playwright install chromium
cp .env.example .env        # put OPENAI_API_KEY in it (git ignores .env); mapping/.env is read too
```

`.env` holds `OPENAI_API_KEY` (brain + Decisions API), optional `OPENROUTER_API_KEY` (Jev), `DADI_USER`/`DADI_PASS`
(login while exploring) and `DADI_<SITE>_SECRET=user:password` (login for `dadi-run`). Variables in the shell win.
The cloud sandbox blocks `api.openai.com`: runs with a real model go on your machine.

## Use

```bash
# the agent: explores, maps, reads the gaps, explores again if a task action is missing, verifies if asked
npm run agent -- https://legacy-portal.example.cl --task "Clerk who enters orders and looks up customers" \
   --actions "search customer,view customer,create order" --verify

# the same path without a language model (Mastra workflow map-site: explore -> map -> validate -> verify)
npm run agent -- https://legacy-portal.example.cl --workflow --task "..." --verify

# the pieces
npm run map -- <url> --task "..." [--actions "a,b"] [--decider auto|openai|jev|rules] [--max-pages 20] [--login-url URL] [--out dir]
npm run remap -- <run_dir> --task-file task.md --actions "a,b"      # map a capture again, no browser
npm run capture -- <url> [--flow flow.js --repeat 2 --headless]       # record a person (or a flow script) using the site
npm run dadi-run -- install <run_dir>
npm run dadi-run -- list
echo '{"folio":"10450"}' | npm run -s dadi-run -- run --site <id> --op act_3
npm run dadi-run -- verify --site <id> [--allow-writes] [--browser]
npm run dev                                                            # Mastra Studio: the agent and the workflow
```

Agent options: `DADI_AGENT_MODEL` (default `openai/gpt-6.2-sol`, any Mastra model string works),
`DADI_AGENT_EFFORT` (default `medium`), `--decider`, `--registry`, `--max-steps 30`, `--max-pages`, `--login-url`, `--out`.
`--allow-writes` only on test sites: it lets the explorer, verify and run-operation submit forms that change data.
The agent cannot turn it on by itself: tools read it from the request context the caller sets.

Each run folder (`runs/<site>_<time>/`) has the same files as the Python version: `handoff.json` (for the builder:
meaning, requests, bindings, connection, outcome evidence, `complete|partial` with gaps), `integration_definition.json`
(checked with the team's validator in `../mapping/validator/`), `replay.json` (for `dadi-run`), `mapping.json`,
`report.md`, `decisions_per_request.json`, `forms.json`, `network.har`, `actions.jsonl`.

Action ids (`act_N` + revision) come from the same registry as the Python mapper, `../mapping/action_registry.json`
(`DADI_REGISTRY` or `--registry` to use another), so ids stay stable whichever version maps a site.

## Builder handoff (test-enforced)

Each business action reaches the catalog builder as an immutable, versioned revision (`dadi.mapping-handoff/1`) that only
becomes `complete` when an executable acceptance case passes in an authorized test environment and every look-alike fails
the same check. Submissions, imports, edits, agent output and pipeline runs all go through that gate; a model's confidence or a
caller-supplied status is ignored. Interfaces, test command and record format for the builder: [HANDOFF.md](HANDOFF.md).

```bash
npm run handoff -- publish <run_dir>                     # a mapping run -> revisions (partial until an acceptance case passes)
npm run handoff -- get <portal> <act_N> [revision]       # lookup
npm run handoff -- ask ask.json                          # ask_mapping clarification
npm run handoff -- verify <portal> <act_N> <rev> --env env.json
npm run test:handoff && npm run demo:enforcement         # mandatory suite + Save Draft/Submit enforcement demo
```

## Evaluate a decider against the labels

```bash
D=/tmp/eval_ops && mkdir -p $D && cp ../mapping/dataset/operator_workday.har $D/network.har
npm run remap -- $D --site intranet.transportes-ejemplo.cl --task-file ../mapping/dataset/task_operator.md \
   --actions "$(tail -1 ../mapping/dataset/task_operator.md)" --decider openai --registry /tmp/eval_registry.json --quiet
npm run evaluate -- $D/decisions_per_request.json ../mapping/dataset/labels.json
```

Baseline with `--decider rules`: precision 0.68 / recall 1.00 (dataset), 0.55 / 1.00 (dataset2), the same as Python.

## Tests

- `npm test`: parity with the Python mapper on the captures in the repo (operator workday, admissions workday, PHP portal).
- `npm run test:agent -- <url> <run_dir>`: the agent loop with a scripted model (no OpenAI call) on a local portal:
  explore-site -> map-capture -> read-run-file -> verify-run.
- `npm run test:handoff`: the mandatory, deterministic handoff suite (12 required tests, secrets scan, agent output path).
- `npm run demo:enforcement`: swaps Save Draft in for Submit, shows the failing check, restores, shows the suite green.
- `npm run test:ambiguity [-- --model]`: held-out ambiguity detection, separate from the gate.
- `npm run typecheck`. CI runs all of the above: `.github/workflows/mapping-agent.yml`.

Checked in the sandbox: parity OK on 5 captures; `dadi-run verify` on the WebForms portal 7/7 over HTTP and 7/7 with
the fallback browser; `dadi map` on the WebForms portal gives the same report as `./dadi map`.

## Layout

- `src/core/`: `universal.ts` (universal rules), `mapper.ts` (HAR -> actions), `deciders.ts` (OpenAI/Jev Decisions API),
  `registry.ts` (act_N), `definition.ts` (integration definition v2 + replay.json), `handoff.ts`, `pipeline.ts`,
  `map-site.ts`, `validate.ts`, `envfile.ts` (.env), `py.ts` (Python-compatible helpers that keep the outputs identical).
- `src/explore/`: `explore.ts` (safe explorer), `capture.ts`, `instrument.ts` (injected logger), `scrub.ts` (credentials out of the HAR).
- `src/runner/`: `http.ts` (session, cookies, redirects, charsets), `runner.ts` (dadi-run: login, fresh page state, ids from
  earlier responses, verify), `browser.ts` (Playwright fallback).
- `src/mastra/`: `tools.ts`, `workflow.ts`, `agent.ts`, `index.ts` (Mastra instance for `mastra dev`).
- `src/handoff/`: `types.ts` + `schema-defs.ts` (versioned contract, `schemas/`), `store.ts` (revisions, getMapping, ask_mapping),
  `gate.ts` (the completion gate), `env.ts` (test environments), `from-run.ts` (pipeline -> gate), `ambiguity.ts` (held-out eval).
- `src/cli/`: `dadi.ts`, `dadi-run.ts`, `agent.ts`, `map.ts`, `evaluate.ts`, `handoff.ts`, `schemas.ts`.
- `test/fixtures/draft-submit/`: the Save Draft vs Submit fixture portal, templates, evidence and stubbed agent proposals.
