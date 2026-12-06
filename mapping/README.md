# Generalist mapping: from network requests to business actions

> The TypeScript version on Mastra, with the mapping agent, is in [`../mapping-agent/`](../mapping-agent/README.md). It writes the same files and shares `action_registry.json`.

The stage between CUA-GUI and Build/Catalog. Input: the HAR of a workday (plus, when there is one, the click log from `capture.js`) and the description of the person's task. Output: `mapping.json` (PoData) with the business actions, their real verb, the HTTP steps of each one, their dependencies and their usage % for prioritizing, plus the team's integration definition v2 and `replay.json` for the runner.

## Quick start: give it the link of a legacy site

```bash
cd mapping
npm install && npm run setup                   # once: Playwright + Chromium
cp .env.example .env                           # then put your keys in .env (git ignores it)
#   OPENAI_API_KEY=...       decider: OpenAI Decisions API (gpt-6-luna), the primary one
#   OPENROUTER_API_KEY=...   decider: Jev on OpenRouter, the alternative
#   DADI_USER=... DADI_PASS=...   if the site needs a login (never on the command line)
./dadi map https://legacy-portal.example.cl \
   --task "Clerk who enters orders and looks up customers" \
   --actions "search customer,view customer,create order"   # optional
```

Options: `--decider auto|openai|jev|rules` (default `auto`: OpenAI if `OPENAI_API_KEY` is set, else Jev if `OPENROUTER_API_KEY`, else rules only), `--registry file`, `--max-pages=20`, `--login-url=URL` (when the login is on another page), `--headed` (watch the browser), `--allow-writes` (also submits forms that write; test sites only), `--out=dir`. The old Spanish flags `--tarea`, `--tarea-file` and `--acciones` still work. Variables set in the shell win over `.env`.

What `explore.js` does (generic, it knows nothing about the site):
- With `DADI_USER`/`DADI_PASS`, it finds the form with a password field and logs in.
- It walks the site's links in one tab, up to `--max-pages`, prioritizing contextual links that match the current objective and are close to the entry page over institutional or global navigation. It skips destructive links, language switches and downloads, and stops on a detected CAPTCHA or a site HTTP 403/429.
- To explore multiple objectives, use a bulleted or comma-separated `Objectives`/`Objetivos` or `Business actions`/`Acciones de negocio` list in `--task-file`, or pass comma-separated `--actions` explicitly. The landing page is shared; then objectives take turns selecting links and safe forms by keyword. Each gets a share of the remaining pages, steps and time, and unused budget is pooled. Without a list, the task remains a single objective.
- `--max-steps=N` counts page loads, return navigations and form attempts; `--max-seconds=N` budgets browsing time (not browser setup, optional login or artifact processing). Multi-objective runs default to four steps and 30 seconds per allowed page; single-objective runs retain the previous page-only default. A very small budget may not reach every objective.
- In default mode, it submits only an unambiguous, visible search or filter control whose effective method and destination are allowed. GET alone does not make a form safe. Forms that need personal data, have ambiguous submit controls or write data stay unsubmitted. Use `--allow-writes` only on test sites.
- The shell and TypeScript explorers use the same implementation. It checks forms in visible same-origin frames, clicks recognized read-only native submit and standard postback controls without fabricating hidden state, and checks for a matching response. For a task-relevant search, it can repeat a successful submit once, varying one field. It looks for another enabled option, a matching result link or identifier in a labeled table column, a native datalist suggestion, then a valid adjacent date. Same-target query links on later pages can also supply a distinct value for a GET form. It leaves controls without evidence at their defaults rather than inventing free text or identifiers; all retries remain subject to the normal stop, pacing and step limits.
- A JavaScript-only search needs one identifiable search field, one clear click or Enter action, and a page-provided value. During the action the browser admits only one same-origin GET carrying that value, without following redirects. Other network requests are blocked; a potential write or mutation-like result stops exploration. A custom action cannot authorize POST, opening a new tab, or sending traffic over a service worker or WebSocket.
- An empty search can use an explicit example in the placeholder, visible field label or description, or a help paragraph immediately following a form with only one editable text field. Plain prompts and unrelated page text are not input values.
- When safe forms compete for the same part of the task, the explorer prefers stronger matches in associated labels and help, then a single search field and clear submit semantics. It skips unresolved ties; forms for distinct task topics can still run independently.
- In `forms.json`, forms with the same action URL (including query), HTTP method and field signature have one record. `page` remains the first page seen, and `pages` lists every observed page.
- It records `network.har` and `actions.jsonl` (which page or form it was exploring at each moment) and hands them to `mapper.py`.

Results in `runs/<site>_<time>/`:
- **`handoff.json`**: what the builder of the API catalog and the MCP catalog needs, one entry per `action_id` + `revision` (see below).
- **`integration_definition.json`**: the team's v2 format (`research-code-daniel/docs/03-integration-definition.md`). Each business action is an `operation` whose id is its `action_id`; `effect` comes from the decided verb (create/update/delete = `write`, read = `read`); forms detected and not submitted become operations too, with the effect the form has. Checked at the end with the team's real validator (`validator/`).
- `replay.json`: the HTTP templates of each operation (method, URL, body, where every field comes from), keyed by `action_id`, for the runner.
- `mapping.json` (PoData, the redacted recorded examples), `report.md`, `forms.json`, `network.har` (scrubbed), `decisions_per_request.json`.

Why `transport: cli` (`dadi-run`) and not `http`: the host's http transport sends the input as JSON, sends no query string on GET, handles no session cookies, urlencoded forms or ViewState, and requires https. A legacy portal needs all of that. Each operation calls `dadi-run run --site <id> --op <action_id>` with the input on stdin; the credential arrives in `DADI_<SITE>_SECRET` as `user:password`.

To map real writes (create, edit, void) on a real site, a person or the CUA agent should do the work with `capture.js` (it records the same things while someone operates), because the automatic explorer must not write to real systems.

## Builder handoff: one actionId and a revision per business action

Another member of the team builds the API catalog and the MCP catalog from the mapping. Their team owns public endpoint paths, MCP tool names, schemas, descriptions and publication checks; the mapping does not generate any of those. What the mapping gives them, per action, is in `handoff.json` (format `dadi.handoff/1`), keyed by `action_id` + `revision`.

**actionId** is opaque: `act_1`, `act_2`, ... It names one business action on one portal ("read guide status" on the SGT portal). The caller's inputs (which guide) and the account used (resolved at runtime) are never part of it.

| Rule | What the mapping does |
|---|---|
| Keep the same actionId when the portal implementation changes | The registry finds the action again by its business name (from the task's action list, the decider or a capture intent) and verb, even if the URLs, buttons or tokens changed. Without a business name, it finds it by its request signature (the request that carries the effect). |
| Advance the revision when the mapping changes | Each action has a fingerprint of its mapping: methods, path templates, query keys, content types, the page loaded first, and every field's kind and source. Values, ids, labels and probabilities are not in it. A different fingerprint means `revision + 1`. |
| Assign a new actionId when the business action changes | A business name and a request signature that match no action of that site (with that verb) get the next `act_N`. |

The registry is `action_registry.json` (next to the code; `--registry` or `DADI_REGISTRY` to use another one). Commit it, so every run and every machine gives the same ids. It keeps, per id: site, verb, name, the names and request signatures seen, the current revision and fingerprint, and the history of revisions with the run that produced each one. The request signature (`<site>__<verb>_<resource>`, `universal.request_signature`) is only used to match; it is never the id.

Each entry of `handoff.json` `actions[]` has:

1. **`meaning`**: `name`, `effect` (`read` or `write`), `verb`, `changes_data`, a one-line `summary`, and `named_by` (where the name came from).
2. **`requests`**: the cleaned HTTP requests in order (`req.1`, `req.2`, ...), each with method, URL template, query keys, content type, body kind, `template` (a JSON pointer into `replay.json`) and `example` (a JSON pointer to the redacted recorded example in `mapping.json`), plus the `har_index`. A page the runner loads first to read fresh hidden state is listed as its own request (`purpose: load_page`).

   When the mapper can associate a recorded request with an event, its optional `trigger` appears in the decisions, mapping, and handoff. It contains the capture `run`, `action_index` (the event's `i`, or its zero-based line number for older logs), event `kind`, evidence `source`, and any captured control selector, tag, type, ID, name or label. A recorder link is last-event context, not proof of causality; `submit_control` pairs a form submit with a matching preceding control click. Other associations use a matching destination, referrer or initiator. No field values, initiator URLs or stack traces are exported.
3. **`bindings`**: for every value a request needs, `source` and `target`. Sources: `caller` (with `input`, `label`, `type`, `required`, and `accepts` for fixed dropdowns), `portal_session` (cookies, login user/password, tokens from the login), `earlier_response` (e.g. a form control or JSON path), `fixed_rule` (constants and pressed buttons), and `runtime_state` (cache-busting timestamps). Targets look like `req.2.body.ctl00$cph$txtFolio`, `req.1.query.folio`, `req.1.path.3`, `req.2.header.x-csrf-token`. Example: `{"source": "caller", "input": "folio", "type": "string", "required": true, "target": "req.1.query.folio"}`.
4. **`connection`**: a pointer to the site-level `connection`: whose session (the end user's own portal account, opened at runtime with the credential in `DADI_<SITE>_SECRET`; or none for a public site), the login request by reference, the session cookie names (never values), and requirements (browser needed or not, anti-bot service in front, device, account role). Descriptions and references only.
5. **`outcome_evidence`**: what proves the result. `response`: status, MIME type, templated title, table columns, JSON keys, file name, and which caller inputs the response echoes. For writes also: `receipt` (templated messages such as `Guía N° {folio} anulada.`, the redirect template, JSON keys), `readback` (a read action that shows the record: `by_id` for update/delete, `by_search` or `by_listing` for create), `confirm_from_receipt` (a read action that takes the id the receipt carries), `verifiable_if_response_lost`, and the `basis` for it.

`fields` groups those bindings into `inputs`, `constants`, and `state` without changing the request templates. Timestamps are `runtime_state`, not constants. A response binding can name `from_action: {action_id, revision}` and the observed extraction path and HAR index instead of asking the caller for an internal field. When the recording cannot establish a runnable result selection, the binding carries an evidence question and the action stays partial.

`status` is `complete` or `partial`; a partial action lists the exact `gaps`, for example: the action could not be matched to a business action, a form was seen but never submitted (safe mode), a write's response shows no receipt, or the recorded request failed. Neither status certifies an API operation.

Install the builder dependencies with `npm ci --prefix ../builder` from `mapping/`. `./dadi map` writes `builder-review.json` for the exact mapped revisions. With no trusted evidence owners configured, it reports questions and serves nothing. To review a saved run without crawling again, see [building from a DADI handoff](../builder/README.md#building-from-a-dadi-handoff).

`mapping.json`, `replay.json`, the integration definition, `dadi-run` and the MCP connector all use the same `action_id` (and carry `revision`). `examples/handoff_webforms.json` is a full example (7 actions of the WebForms test portal, 3 of them writes).

## Deciders: who answers the per-request questions

| `--decider` | API | Key | Model |
|---|---|---|---|
| `openai` (primary) | OpenAI Decisions API, `POST https://api.openai.com/v1/decisions` | `OPENAI_API_KEY` | `gpt-6-luna` (`DADI_OPENAI_MODEL`) |
| `jev` (alternative) | OpenRouter Decisions API (alpha), `POST https://openrouter.ai/api/alpha/decisions` | `OPENROUTER_API_KEY` | `typesafe/jev-latest` (`DADI_JEV_MODEL`) |
| `rules` | none: the universal HTTP baseline | | |

The [OpenAI Decisions API](https://developers.openai.com/api/docs/guides/decisions) receives an ordered trace as shared `input_json` and named questions for requests that still need a decision: `role`, `verb`, `critical` (a predicate), `business_action` when the task supplies action choices, and a choice for the strongest evidence. Windows of up to 80 requests stay within the API's 400-question limit. Reliable observed reads still appear in the trace, but only receive an action-assignment question when there are action choices. Refused, ambiguous, invalid, or low-confidence answers keep the corresponding rules values, and transport failures fall back per window. Jev continues to ask about one request at a time.

The decisions feed the existing action catalog: the action verb drives read/write safety, recorded dependencies and controls distinguish caller inputs from derived state, and captured responses provide outcome evidence. The model does not invent inputs or output fields. `--dump-decisions` with `--decider rules` previews OpenAI trace bodies without a key. `python3 deciders.py openai` sends one small request to check the key.

## dadi-run: run the mapped operations (Build stage)

`dadi-run` replays over HTTP what the Mapping left in `replay.json`, the way the browser would, and returns JSON. It is the `command` of the integration definition's `cli` transport.

```bash
./dadi-run install runs/<site>_<time>            # puts replay.json (and handoff.json) in sites/<id>/
export DADI_PORTAL_SECRET='user:password'        # the exact name is in credentialEnv
echo '{"estado":"Emitida"}' | ./dadi-run run --site <id> --op act_35   # or the action's name: --op "search guide"
./dadi-run list                                  # operations (action_id, revision, name, inputs) of each site
./dadi-run verify --site <id> [--allow-writes]   # replays each operation with the recorded values and looks for the change
ln -s "$PWD/dadi-run" /usr/local/bin/dadi-run    # so Harness finds it on the PATH
```

Output: `{"ok", "action_id", "revision", "action", "via": "http"|"browser", "errors", "result", "steps", "ms"}`, where `result` is a summary of the last response (title, messages, tables, form fields, links, JSON, or the downloaded file).

What it resolves on its own, with universal rules: login and cookies (and it logs in again if the session expires), fresh page state before each POST (`__VIEWSTATE`, `__EVENTVALIDATION`, `javax.faces.ViewState`, csrf, with no fixed names), ids and tokens that come from earlier responses, anti-cache timestamps, and dropdowns by their visible text ("Metropolitana" -> the option's value). If the HTTP replay fails, it repeats the operation in a real browser filling the same fields (`DADI_FORCE_BROWSER=1` forces it); a field or button that is not on the page makes it fail instead of reporting success. `verify --allow-writes` runs create before update and delete, and feeds the id the create just produced (from the result URL or JSON) to the update and delete, so it never touches recorded records.

Each field of each step is classified in `replay.json`: `parameter` (the person types it; it goes into the inputSchema named after its visible label and, for a fixed dropdown, with an `enum`), `page_state`, `dependency`, `session`, `button`, `constant`, `timestamp`, `secret`, `user`, `file` or `external`. With two passes using different inputs (`capture.js --repeat=2`) the variation between passes confirms what is a parameter. Input names come from the site's visible labels, so they are in the site's language (`rut_cliente`, `region_destino`).

Live test portal, ASP.NET WebForms style with a signed ViewState and real EventValidation: `python3 examples/portals/webforms.py` (user `operador`, password `sgt2026`), with the operator's flow in `examples/flows/webforms.js`.

Passwords never stay in the artifacts: `capture.js` and `explore.js` replace them (and mark the username) in the HAR and in the action log, field values are never logged as labels, and the mapper masks them by field name or by value.

## Principle: nothing site-specific in the code

The code only has rules that hold for any site and stack. Everything that depends on the site is decided by a **Decisions API** (OpenAI `gpt-6-luna`, or Jev).

| Step | Who decides | What it does |
|---|---|---|
| 1. Universal rules | code | Drops static files (by extension or MIME), known telemetry and trackers, first-party timing beacons, anti-bot and CDN challenge endpoints (Incapsula, Cloudflare, Akamai, PerimeterX, DataDome), language switches, OPTIONS, third parties, failed requests and polling. |
| 2. Compact description | code | Per request: method, URL with generic ids, body with opaque tokens cut, summarized response (JSON, visible text of the HTML/XML), previous and next request, the click that triggered it. |
| 3. Decision | **decider** | Per request, 4 typed questions: `role`, `critical`, the real `verb` and `business_action` (see Deciders). |
| 4. Dependencies | code | If a critical request uses a value that came from another response (token, id, ViewState, hidden input, Set-Cookie, Location), that other one becomes critical too. |
| 5. Catalog | code | Groups consecutive critical steps by action, computes `usage_pct` (times it appears / total), gives each action its `action_id` and `revision` from the registry, and writes the handoff. When one business label covers sequences that reach different routes, the most frequent sequence is the action and every sequence with a route it does not carry stays as its own action (`<name> (<file>)`, `variant_of` in `mapping.json`, partial in the handoff with the gap to confirm), so no critical route is lost. |

The request state every decider gets has these keys: `request` (`method`, `url`, `query`, `relevant_headers`, `body`), `response` (`status`, `summary`), `triggering_ui_action`, `prev_request`, `next_request`, plus the person's task.

Filenames stay literal unless sibling requests show convincing variation. The mapper uses capture metadata and HTML evidence to recognize task results even without query parameters, and promotes providers only when a request in the same run and recorded pass consumes their value. `decisions_per_request.json` includes filtered requests, the reason for each outcome, and per-field model confidence and fallback provenance.

Decider payloads include capture and result structure and identify any consumed fields. Complete, valid model answers are cached locally by a hash of the full payload (including the task, model and questions), provider and cache version. The cache stores answers, not HAR content. Use `--no-decision-cache` to bypass it or `--decision-cache-dir <dir>` to override the default (`${XDG_CACHE_HOME:-~/.cache}/dadi/decisions`). `evaluate.py` also reports exact role and verb accuracy when labels are supplied.

This way a POST to the same URL in ASP.NET WebForms, JSF or PHP is told apart by what it really does, without per-framework rules.

Successful HTML results from an observed read-only filter can stay critical. The explorer records the effective submit target at the click. When a task-matching visible date control leads to a query navigation, it records the browser's actual URL rather than assuming the site's query format.

For independent queryless GETs recognized as the same business read, two sibling routes can promote a segment or numeric/date filename token to a caller input. The matching responses must have the same supported result shape and distinct content. A single filename stays literal; recorded alternatives are evidence for the builder, not a publication receipt.

The baseline (no decider) also knows these universal HTTP facts: a POST that only suggests while typing (`suggest`, `autocomplete`, `typeahead`) is `ui_support`; a POST that searches, filters, queries, calculates, simulates or quotes (by its path or by a body key such as `q`, `query`, `searchText`), and a Liferay resource request (`p_p_lifecycle=2`), are `business_read`, not writes.

## Usage

```bash
# capture (or use a HAR exported from DevTools)
node capture.js https://portal.example.cl capture/

python3 mapper.py capture/ --task-file task.md --actions "action 1,action 2,..." [--decider openai|jev|rules]
python3 mapper.py capture/ ... --dump-decisions bodies.jsonl   # see exactly what is sent to the decider
python3 evaluate.py capture/decisions_per_request.json labels.json   # labels optional: catalog coverage alone (LOST ROUTE lines)
python3 handoff.py capture/                                    # rebuild handoff.json from mapping.json + replay.json
```

## Test datasets (two different stacks, same pipeline unchanged)

| Dataset | Stack | Requests | Actually critical | Baseline (`--decider rules`) |
|---|---|---|---|---|
| `dataset/` dispatch-guide operator | ASP.NET WebForms | 131 | 26 | precision 0.68, recall 1.00 |
| `dataset2/` medical center admissions | JSF/PrimeFaces + classic PHP + REST | 79 | 22 | precision 0.55, recall 1.00 |

The baseline finds everything critical (thanks to the dependency closure), but it confuses interface POSTs (dropdowns, autocomplete, opening modals, selecting a row, polling with ViewState) with business writes. That is exactly what the decider has to solve. With English action names on a Spanish site the baseline also cannot name the operations (it falls back to verb + path, and the handoff marks them partial); the decider matches them across languages.

To compare a decider against the baseline (needs network access to the API):

```bash
cd dataset && mkdir -p cap && cp operator_workday.har cap/network.har
python3 ../mapper.py cap --site intranet.transportes-ejemplo.cl --task-file task_operator.md \
  --actions "$(tail -1 task_operator.md)" --decider openai --registry /tmp/eval_registry.json --quiet
python3 ../evaluate.py cap/decisions_per_request.json labels.json
```

## Request-level business action accuracy

From the repository root, run the offline rules baseline or compare a decider:

```bash
python3 mapping/eval/score.py > rules-eval.json
python3 mapping/eval/score.py --decider openai > openai-eval.json  # or --decider jev
python3 mapping/eval/score.py --min-f1 0.50                       # exit 1 below the micro F1 threshold
python3 mapping/eval/score.py --gold mapping/eval/gold/portal_php.json \
  --decisions connector/catalog/portal_php/decisions_per_request.json
python3 -m unittest discover -s mapping/eval -v
```

The JSON report gives per-capture and micro-averaged precision, recall, F1 and
verb accuracy, plus false positives, misses, verb errors and uncertain labels
per capture. A predicted business action is a request the mapper marked both
critical (after dependency closure) and `business_read` or `business_write`.
Missing (filtered) requests count as negative predictions. Auth, navigation
and dependency-only steps are not gold business actions; this is not a test of
workflow replayability, catalog grouping, or action IDs. Verb accuracy is over
matched actions only (`null` if there are no matches). Uncertain requests are
excluded from all metrics.

Rules baseline (635 requests, 4 uncertain):

| Capture | TP / FP / FN | Precision | Recall | F1 | Verb accuracy |
|---|---:|---:|---:|---:|---:|
| Operator workday | 18 / 12 / 0 | 0.600 | 1.000 | 0.750 | 0.611 |
| Admissions workday | 15 / 18 / 0 | 0.455 | 1.000 | 0.625 | 0.733 |
| PHP portal | 4 / 0 / 1 | 1.000 | 0.800 | 0.889 | 1.000 |
| CMF public crawl | 4 / 0 / 2 | 1.000 | 0.667 | 0.800 | 1.000 |
| Aggregate | 41 / 30 / 3 | 0.577 | 0.932 | 0.713 | 0.732 |

OpenAI Decisions API baseline (`gpt-6-luna`, same captures):

| Capture | TP / FP / FN | Precision | Recall | F1 | Verb accuracy |
|---|---:|---:|---:|---:|---:|
| Operator workday | 16 / 2 / 2 | 0.889 | 0.889 | 0.889 | 0.938 |
| Admissions workday | 15 / 0 / 0 | 1.000 | 1.000 | 1.000 | 1.000 |
| PHP portal | 0 / 0 / 5 | 0.000 | 0.000 | 0.000 | — |
| CMF public crawl | 2 / 1 / 4 | 0.667 | 0.333 | 0.444 | 1.000 |
| Aggregate | 33 / 3 / 11 | 0.917 | 0.750 | 0.825 | 0.970 |

The synthetic labels use the existing workdays' action annotations, checked
against the captured requests/responses, with business verbs added. For the PHP
capture, customer list/search/detail are reads, the order form was never
submitted, and the background balance lookups are uncertain. All other
requests in a reviewed capture are negatives.

The CMF fixture is a privacy-minimized projection of the public crawl: it
keeps all 385 requests in order and retains representative titles, headings,
table headers and pseudonymized directory links instead of raw response bodies.
Cookies, raw analytics parameters and personal information are not included.
The directory list/detail, sanctions list and resolutions list are reads; the
homepage news fragment is not a user action. The publications page is uncertain
because it mixes navigation and a recent-content list. Neither write forms
logged but not submitted nor search/filter requests absent from the HAR are
labels. These scores measure the requests that were captured, not crawl coverage.

Gold keys use HTTP method, normalized URL path, a signature of the host and
canonical query/body, and an occurrence number for repeated signatures. The
request-set digest guards against scoring a changed capture without review.
Precomputed decisions must come from the exact same single HAR in its original
entry order, since the mapper only writes entry indices. When running the mapper,
the scorer stages the HAR and any related action log/forms in a temporary
directory and uses a temporary registry. For API deciders, check the report's
`decision_sources` counts: polling and full-request API fallbacks can be tagged
`baseline`; per-question fallbacks are not broken out.

To add a capture, use `request_ids(entries)` and `digest(sorted(ids))` from
`mapping.eval.score` on the HAR's `log.entries`. Use those IDs as keys in
`actions` (business verb and action name) or `uncertain` (reason), and the
digest as `request_set_sha256`. The `har` and optional `task_file` paths are
relative to the repo root (or absolute for local captures). Use `--gold` to
score a local label file.

## Files
- `dadi`: CLI `./dadi map <url>` (explore + map).
- `explore.js`: safe automatic explorer.
- `capture.js`: Playwright; records the HAR + the click/submit/intent log while a person (or a flow script) works.
- `instrument.js`: script injected in each page to log clicks, submits and intents.
- `scrub.js`: removes cookies, credential headers and the login credentials from the HAR and the action logs.
- `mapper.py`: the pipeline (standard library only).
- `deciders.py`: the OpenAI and Jev Decisions API backends (same questions); `envfile.py` loads `.env`.
- `registry.py` + `action_registry.json`: stable `act_N` ids and revisions across runs.
- `handoff.py`: `handoff.json` for the builder (meaning, requests, bindings, connection, outcome evidence).
- `universal.py`: universal rules shared by the mapper and dadi-run (noise and ids ported from har2sdk, MIT, see NOTICE; anti-bot, beacons, language switches; `request_signature`).
- `to_definition.py`: mapping.json -> integration definition v2 + replay.json.
- `dadi-run`, `dadi_run.py`, `browser_replay.js`: the runner and its fallback browser.
- `validator/`: the team's validator (definition.mjs, validation.mjs) with a stub of `workers/validation.mjs` per docs/03.
- `evaluate.py`: precision and recall against labels.
- `examples/`: toy portals and flows. `portal_php.py` (login demo/demo, lists, search, write forms, delete links) is for trying `./dadi map http://127.0.0.1:8770/` without internet; `portal_legacy.py` is a single page over a JSON API; `portals/webforms.py` is the live WebForms portal.
