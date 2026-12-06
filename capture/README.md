# dadi capture

Records a real session on a legacy portal with login and writes **only an anonymized copy**: the HAR with bodies, the UI action log, and the HTML and a screenshot of every step. The team uses these captures to build local "twins" of the portals for simulation.

```bash
cd capture
./dadi capture https://www.mercadopublico.cl --portal mercadopublico --task-file tasks/mercadopublico.md
```

The first run installs the dependencies and Chromium. A Chromium window opens:

1. You log in yourself. Nobody else types or sees your credentials.
2. A small **DADI rec** bar sits at the bottom left: **Next pass** (pass1, pass2...), **Error pass** (error1...), **Mark step**, **Finish**.
3. Do the task. Each request, action and step is tagged with its pass.
4. Press **Finish**, close every window, or press Ctrl+C in the terminal (SIGTERM and SIGHUP too). A second Ctrl+C aborts and writes nothing.

To anonymize a HAR exported somewhere else (Chrome DevTools, another tool): `./dadi anonymize file.har --delete-input`.

Every capture ends with an independent audit of the folder (also `./dadi audit <dir>`): it re-reads the files and flags any cookie, `Authorization`, token, CSRF, ViewState or password field that is not a placeholder, any JWT, any e-mail that is not `user<n>@example.com`, and any +56 phone that is not a fake.

## Output

Written to `capture/out/<portal>-<time>/` (git-ignored) or `--out dir`:

| File | What it holds |
|---|---|
| `network.har` | HAR 1.2 with request and response bodies. Each entry has `_dadiPass` (setup, pass1, pass2, error1) and `_dadiAction` (index of the last UI action before it). |
| `actions.jsonl` | Clicks, changes (typed values, already anonymized), submits, navigations, downloads, dialogs, pass changes. |
| `steps/NNNN.png`, `steps/NNNN.html`, `steps/index.jsonl` | Screenshot (sensitive boxes blacked out) and HTML of the page after each load and each action. |
| `task.md` | The task: objective, order of steps, evidence of success. |
| `redaction_report.md`, `.json` | What was replaced, where, which fields, what was dropped, and the leak check. Counts and placeholders only, never originals. |

## What is anonymized

Raw traffic lives only in memory. Nothing raw is written to disk.

| Kind | Found by | Becomes |
|---|---|---|
| Cookies, `Set-Cookie`, session ids | cookie headers, `;jsessionid=` | `DADISESSION1`, `DADICOOKIE2` |
| `Authorization`, tokens, tickets, OAuth `code`/`state`, JWT | header, field names, JWT shape, long high-entropy values | `Bearer DADIAUTH1`, `DADITOKEN3` |
| ViewState, EventValidation, CSRF | field names (`__VIEWSTATE`, `csrf`, meta `csrf-token`...) | `DADIVIEWSTATE1xxxx...` with the original length |
| Passwords | field names, `type=password` | `DADIPASSWORD1`; never logged from the page |
| RUT | regex with valid check digit, `rut`/`dv` fields, JWT and JSON claims | another valid RUT, same format; a `dv` field next to it is updated |
| Names | name fields, JSON and JWT claims, "Bienvenido ...", "Razón social: ...", typed values, `~/.dadi/redact.txt` | `Name1` (keeps upper/lower case) |
| E-mails, phones, addresses | regex (+56) and field names | `user1@example.com`, `+56 9 0000 0001`, `Address1` |
| Amounts | `$` amounts and amount fields (monto, total, honorarios...) | same number of digits and format |
| Other typed text | the action log | `Typed1` |

The same original always maps to the same placeholder, in every request and in every encoding (URL, Latin-1 URL, HTML entities, JSON escapes), so the dependencies between requests survive: the ViewState a page returns is the one the next POST sends, the session cookie set at login is the one every later request carries. ASP.NET UpdatePanel responses get their lengths recomputed. Binary bodies (PDF, images) are not kept.

Before writing, a leak check scans the output for every original value. A request that still leaks loses its bodies, or is dropped, and the report says so.

Add what the portal shows without a label (your name, RUT, e-mail, phone, address, company), one per line, to `~/.dadi/redact.txt`, or use `--redact-file` or `DADI_REDACT="a;b"`.

## Safety while recording

- Confirm and prompt dialogs are always dismissed. A final "¿Emitir?" never gets accepted by the tool.
- Search fields (buscar, query, keyword...) are kept, so the twin knows what was searched.

## Agent control

While recording, an agent (or a script) can drive the browser through files in `capture/out/.control/`, and it only ever reads anonymized data:

- write `cmd.json`: `{"id": 1, "op": "view"}`, then `click {ref|text}`, `fill {ref, value}`, `select {ref, value}`, `check {ref}`, `press {key}`, `goto {url}`, `back`, `scroll {dy}`, `tab {index}`, `pass {kind: next|error}`, `mark`, `wait {ms}`, `finish`; add `"shot": true` for a screenshot;
- read `result.json` (same `id`), `view.txt` (anonymized outline: numbered elements like `[0.12] input:text label="RUT receptor" value="11.111.111-1"`, plus the page text) and `view.png` (screenshot with sensitive boxes blacked out).

It never fills a password field, and it refuses anything that could commit something for the person unless the command carries `"force": true`, which the agent sends only after the person says yes. `--no-control` turns it off. The guard (`src/guard.ts`) uses universal rules only:

- It judges the control that gets pressed (the button around a matched `<span>`, the link around an `<img alt>`), by its text, value, aria-label, title and alt.
- Commitment verbs in any form a button uses (emitir/emita, enviar/envía, anular, eliminar, generar, grabar, guardar, registrar, finalizar, firmar, pagar, aceptar/acepto, confirmar, submit, delete, pay...), not nouns or participles ("Consultar boletas emitidas" passes).
- Action URLs (`?accion=anular`, `/boleta/EmitirBoleta.aspx`) on links, form actions and `goto`.
- A "Sí", "OK", "Aceptar" or "Continuar" in a modal that talks about a final action, and any such confirmation in the two minutes after a blocked attempt.
- Every form submit is blocked by default unless it is a search, filter, preview, next/back, close or download; Enter in a field and Space on a button are judged the same way, and so are checkboxes.
- Downloads are logged by file name only; the file itself is never saved.

### Cua Driver as the hands (`--driver cua`)

With `--driver cua`, the same commands go through [Cua Driver](https://github.com/trycua/cua) (MIT): clicks and typing travel through the operating system's accessibility layer, in the background, without taking the mouse, the way a person's would. Playwright keeps recording the network. Because Cua works on any window, the same driver serves other browsers and desktop apps.

- `view` reads the window's accessibility tree and writes it anonymized: `[104] TextField "¿Qué desea buscar?" = "computadores"`, `[33] Button "Iniciar Sesión"`, `[56] CheckBox "Publicado" checked`. Browser UI (address bar, tabs, menus) is left out unless the command carries `"chrome": true`; `"query": "buscar|monto"` narrows a large tree.
- Refs are element numbers of the last read. Read again after the page changes.
- `fill` types with `type_text`, `select` uses `set_value`, `click`/`check` press the element, `press {key}` sends a key. `goto`, `back`, `tab`, `wait`, `pass`, `mark` and `finish` work as with Playwright.
- Same guards: password fields (secure text fields) are refused for `fill` and `select`, values with a line break are refused (they would be typed as Return), refs and text searches only reach elements of the last view, and the final-action rules above apply to the pressed element (every web button counts as a submit).
- Needs `cua-driver` on the PATH (or `DADI_CUA_BIN` / `--cua-bin`) with Accessibility and Screen Recording granted. dadi starts the Cua daemon if it is not running and stops it at the end. It does not change your Claude Code settings.

## Options

`--portal name`, `--out dir`, `--task "..."` or `--task-file f`, `--redact-file f`, `--channel chrome` (use the installed Chrome instead of Playwright's Chromium), `--no-screenshots`, `--headless`, `--driver playwright|cua`, `--cua-bin path`.

## Tests

```bash
npm install && npx playwright install chromium
npm test            # anonymizer unit tests + end-to-end capture and agent control against a local portal
npm run typecheck
```

Needs Node 22.18 or later (TypeScript runs directly); with an older Node the `dadi` script falls back to `npx tsx`.
