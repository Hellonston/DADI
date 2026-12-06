# Catalog builder

Run the commands below from `builder/`. The mapping team owns the repository’s sibling `mapping/` module. The demo uses synthetic handoffs in `fixtures/application/`.

Requires Node 22.13+ and Chrome or Chromium. Set `CHROME_PATH` if Chrome is outside the supported default locations. Run `npm ci`, `npm install --prefix ../mapping`, `npm run setup --prefix ../mapping`, and `npm test`; the URL-to-catalog test also uses Python 3. Run `npm start` for a local interactive application portal and a verified HTTP/MCP catalog. It prints their loopback URLs. Select Save or Submit in the portal to see the state and receipt count.

For the live designer, supply `OPENAI_API_KEY` through the environment and run `npm run test:live`. This exercises four independent model decisions with the Mastra Agent, OpenAI Responses, `gpt-6.2-sol`, low reasoning effort, no tools and structured output. Only synthetic handoff data goes to OpenAI. Use `npm start -- --live` for a running catalog built with the live model. The default demo and CI test use a deterministic designer and need no API key.

### Building a catalog from mapped revisions

`npm start` runs the compiled builder on two local application actions. It starts a browser reference for each action, tests the proposed operation through OpenAPI and MCP, then serves the verified entries. The console prints a decision for each action. To exercise a second portal family, run `node --test test/compiled-engine.test.mjs`. Its library fixture includes two branches with the same copy code.

```mermaid
flowchart LR
    K[Portal + action_id + revision] --> W[Parallel revision workers]
    W --> E[Match pinned packet and reviewed evidence]
    E --> C[Compile typed recipe]
    C --> D[Mastra proposes descriptor or asks mapping]
    D --> H[HTTP check in fresh portal]
    H --> M[MCP check in another fresh portal]
    M --> J[Join workers and check name collisions]
    J --> A[Serve verified entries]
```

```js
import { buildCatalogRevisions } from './src/build/catalog-build.mjs';
import { createVerifiedCatalog } from './src/catalog/catalog.mjs';
import { liveDesigner } from './src/build/agent.mjs';

const decisions = await buildCatalogRevisions(keys, {
  loadMapping, sourceSnapshot, reviewEvidence, loadReference, designer: liveDesigner()
}, {concurrency: 4});
const server = await createVerifiedCatalog(portalOrigin, decisions, {context});
```

One batch builds one portal. Each exact key has `portalRef`, `actionId` and `revision`. Mapping supplies the intent, request reference, source evidence and request recipe. The custodian retains `evidenceSnapshot(packet)` at ingestion and returns it by key. `reviewEvidence(packet)` checks cited facts against the independent registry. The model sees the cleaned packet and proposes the public name and description or a clarification. The compiler owns execution. Reference cases stay outside the model context.

### Building from a DADI handoff

`mapping/dadi map` automatically reviews the saved handoff and replay. To review again with evidence, use `node build-handoff.mjs <run-dir> <owners-module.mjs> [serve]` from `builder/`, or pass `--build-owners <owners-module.mjs> [--serve-catalog]` to the mapper. The local, trusted ES module exports:

- `loadProjection(key)`: reviewed, top-level terminal JSON response fields and their primitive types (e.g. `{status:'string'}`).
- `sourceSnapshot(key)`: the independently retained `evidenceSnapshot(handoffPacket(handoff, replay, action, projection))` computed at trusted source ingestion. The adapter exports `handoffPacket` from `src/build/handoff-build.mjs`.
- `reviewEvidence(packet)` and `loadReference(key)`: independent review and expected results plus effect/readback, exercised on fresh loopback sandboxes. The capture is not an independent reference.
- `designer(packet)`: a reviewed descriptor or a clarification request.

The adapter compiles same-origin GET/POST recipes with primitive JSON result fields. Unsupported session, extraction or result-selection requirements produce questions rather than substituting captured values. The report `builder-review.json` is review output, not an executable catalog; `serve` registers only entries accepted in the current build on both HTTP and MCP.

A version 1 request declares the public fields and their wire bindings. For example, a lookup preserving a string identifier can use this recipe.

```json
{
  "version": 1,
  "input": {"copyCode": "string"},
  "steps": [{
    "id": "lookup",
    "method": "GET",
    "path": "/inventory/search",
    "query": {"copy": {"input": "copyCode"}},
    "outputs": {"title": "string"}
  }],
  "output": {"itemTitle": {"type": "string", "from": {"previous": ["lookup", "title"]}}}
}
```

Steps use static paths on the trusted origin. GET takes query parameters. POST also accepts a body with form encoding by default or `"encoding":"json"`. Values come from a declared input, a primitive literal, a selected trusted context field or a previous step's declared output. Public inputs and outputs support strings, finite numbers and booleans. Supply only nonsecret per-connection business values through `context`; the recipe can select these values. The executor validates required response fields and refuses redirects. A write with an uncertain outcome returns `outcome_unknown` and gets no automatic replay.

The verifier supplies `loadReference(key) → { ...key, effect, cases, open }` and explicitly declares a `read` or `write` effect. Each case provides `args`, `expected` and `observation: { path, before, after }`. The observation should cover the target and neighboring records. Parameterized actions require distinct case inputs. `open()` provisions a fresh isolated loopback portal for each invocation and returns `{url, context, close}`. The builder compares the returned object and the observed state through each transport. A verification receipt pins the mapped packet and reference cases by digest.

For a parameterized read, the reference owner must provide two cases per public input (cases may be reused): only that input changes, both results match the declared projection, and their content differs. The builder then replays both through HTTP and MCP in fresh loopback sandboxes. A binding without this evidence holds the entire revision as insufficient evidence; it is not silently fixed to the captured value. This adds no write probes and does not replay against public sites. Capture samples can help select scenarios but do not replace independent expectations.

For a mapped sibling route input, reference cases must cover two of the observed values. The compiled GET fills one validated path slot; it cannot change the origin or add path separators.

Standalone public reads can use the stateless GET runtime. The
builder must find a successful same-origin request without cookies, credentials,
or session headers in the HAR for every exposed value. For a query parameter,
the recipe admits two observed values for one caller-bound key; all other query
keys must have fixed captured values, and both full URLs must match the HAR.
The runtime only accepts the observed values, sends no credentials, follows no redirects, spaces
requests by at least a second, and stops on 401, 403, 429, or a detected challenge.
An optional supplemental HAR can provide additional cookie-free observations:

```sh
node build-handoff.mjs <run-dir> - review <supplemental-har>
```

HTML results are projected into `rows`, with the table's headers as string
fields. Explicit headers take precedence over using the first row; column spans
are expanded, and task text and populated table size distinguish candidate
tables. Ties or a changed column schema block the result. A capture can ground
the projection but does not replace the independently reviewed snapshot and
reference cases required to publish through HTTP or MCP.

For one explicitly approved public table action with two observed values,
the verifier can issue two fresh paced GETs and use the original HAR (not the
supplement) as the reference for the projected rows. Give the exact HTTPS
origin. The shared Decisions API decider selects the tool and input names
from bounded evidence-derived choices. Missing, low-confidence and invalid
choices use deterministic names; the review records why, per field.

```sh
node build-handoff.mjs <run-dir> - serve <supplemental-har|-> --verify-public <action-id> <https-origin>
```

Add `--probe-public` when an exact observed GET was captured with cookies or
other browser context. This option uses the original archive to select and
validate the two URLs before sending any requests. The verifier sends at most
one paced, cookieless GET to each exact URL, follows no redirects, and stops
on HTTP 401/403/429 or a challenge. Both results must match their archived
column names and observed cell types and differ in content between inputs.
At least one must match its archived rows exactly. The snapshot pins that input
as the archive anchor; its expected rows still come from the archive. If the
other result has changed, its cookieless observation supplies the pinned
expectation for the loopback HTTP/MCP checks, without additional portal requests.
Cells remain strings in the contract; the type check distinguishes numeric,
boolean and text values among nonempty cells. Ordinary reviews and verification
without this option retain the original gate, including exact matching for both
inputs.

Missing, conflicting or otherwise unverified archive results hold the revision. The
local receipt ties the request mapping to each successful public response's
URL, status, request time, safe response headers, decoded-body byte hash and
projected rows. The HTTP/MCP verification uses fresh loopback fixtures serving
the live responses and compares them with the pinned expectations; it does
not issue extra public requests or claim a public state readback. Keep the
receipt and captures local. Use `review` instead of `serve` to omit the catalog.
Use `--name-decider rules` for deterministic naming and `--task-file path`
to supply task context beyond the captured action name. With
`--reuse-receipt path`, pass a trusted, already verified local receipt for the
same action, revision and archive. It rechecks the stored projected responses
through HTTP and MCP with the new input name, without new public requests.

| Decision | Outcome |
| --- | --- |
| `verified` | The catalog can serve the entry. |
| `insufficient_evidence` | Return the question to mapping or the reference owner. |
| `invalid_proposal` | Correct the descriptor or conflicting public name. |
| `binding_mismatch` | Compare the candidate result and observed effect with the independent reference. |
| `verification_incomplete` | Restore the dependency or fixture and rerun verification. |

The version 1 compiler covers ordered GET and POST workflows. Pagination, polling, optimistic concurrency and receipt recovery still run through the older evaluation adapters. Production authentication, per-user connections, durable publication and version rollback remain separate work. Passing reference cases establishes behavior for their inputs and observations. The relevance of a model-written name and description still requires editorial judgment.

### Original application regression fixture

The original regression fixture owns a separate lookup by portal, action and revision. It opens the real local HTML form in Chromium and performs the reference action. It checks the target, control record and receipt count against the prewritten business expectation. For Submit, it resets the fixture and performs Save Draft as a contrast. It then resets equivalent state for each candidate invocation and calls both the generated HTTP route and a real MCP client/server pair. It compares the returned data and all fixture records. Read cases cover both draft and submitted values. The model receives neither the UI selectors nor the verification code.

Four synthetic handoffs exercise correct Submit, correct Read, Save mislabeled as Submit, and a missing outcome observation. They are counterfactual test inputs, not four stored immutable revisions. Verification is in-process and uses a single fixture account. Generated operation names and descriptions are model proposals; behavioral checks cover the two supported action kinds. Those four counterfactuals remain regression fixtures for the original adapter.

The OpenAPI document is available at /openapi.json. The HTTP catalog at /catalog lists each verified POST route. Send a JSON body such as {"applicationId":"00142"}. The Streamable HTTP MCP endpoint is /mcp. Both invoke the same compiled operation in the demo.

### Clarification benchmark

Run `npm run eval:clarification` with an OpenAI key for eight model calls. It writes `eval/clarification-results.json`. The booking portal uses a fresh one-use quote, two calendars with the same slot ID, and Hold/Confirm commands with identical acknowledgements. Four matched pairs remove one material fact at a time. Expected labels and question rubrics are never sent to the model.

Measure unnecessary asks among complete handoffs, missed asks among ambiguous handoffs, and precision among actual asks. Inspect each question against its rubric: a useful question requests evidence that resolves the specific uncertainty. A failed provider or fixture run is an evaluation error. The independent browser reference tests the booking binding over local HTTP. This fixture evaluates the designer and verifier separately; the original application fixture covers generated OpenAPI and MCP transports. Keep this corpus for regressions and use fresh held-out portal families for future model comparisons.

### Held-out portal test

Run `npm run eval:holdout` for twelve separate live generations on synthetic payroll and warehouse portals. The prior booking baseline is preserved at `eval/booking-baseline.json`. The benchmark records prompt and fixture hashes, raw clarification choices, actual questions, and the builder's final decisions. `npm test` exercises the shared structural precheck and offline E2E without a key. In production the precheck can skip the designer; in evaluation the raw model is measured even on packets the precheck would hold. See `eval/question-review.md` for the question-quality rubric applied to the first saved report.

Run `npm run eval:archive` for five more live decisions on a cursor-paginated read portal. Run `npm run eval:containment` for a deterministic always-propose fault injection across all 17 held-out cases. See the saved raw reports in `eval/`. Request templates with only free-text steps need a typed template before the production structural gate can accept them; the original booking retest intentionally retains its old packet format for raw-model comparison.

### Exact release decision gate

Run `npm run eval:release` for the 29-case forced-proposal suite. Run `npm run eval:release -- --live` for the live designer on the same cases. Each command exits unsuccessfully on any expected/actual mismatch, including an unnecessary hold. The model sees only the synthetic handoff. The verifier uses a separately retained source inventory, a portal/action/revision-scoped table of reviewed observations, and a browser-run reference. The observation tables simulate a trusted mapping/evidence custodian. They cannot establish the authenticity of real customer evidence.

The cases span payroll, parcel dispatch, document pagination, asynchronous report generation and concurrent stock reservation. The latter two simulate an acknowledgement before completion, a competing adjustment, and a dropped HTTP connection after commit. Recovery consults an intent-specific receipt, checks the target and resumes without issuing another write. Correct controls must verify, ambiguous records must hold, wrong executors must fail, and portal outages must remain operational failures. This is exact agreement on a finite local regression suite. Store independent unseen cases before using the results to compare models.

`eval/release-live-first.json` preserves the first live run. Four export/stock handoffs were marked complete despite missing their concrete request recipes. They were expanded for the follow-up run; expected decisions were retained.

Two intermediate reports isolate remaining specification gaps: `eval/release-live-recovery-gap.json` covers the missing origin of the intent identifier; `eval/release-live-ready-gap.json` covers the missing link between job readiness and an actual downloadable report. The final workflow declares the runtime header binding and checks a real local download against the requested account.
