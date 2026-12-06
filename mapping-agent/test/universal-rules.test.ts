// Universal rules added after the bcentral.cl run (both implementations): published documents are static, anti-bot pages and
// empty or trivial results are not evidence, footnotes are not errors, image-button postbacks that only show data are reads.
// The Python helpers must answer exactly like the TypeScript ones.
//   npx tsx --test test/universal-rules.test.ts
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { ROOT } from "../src/core/envfile.js";
import { imagePostback } from "../src/core/mapper.js";
import * as U from "../src/core/universal.js";

const DOCS: [string, string, boolean][] = [
  ["/documents/33528/133471/Solicitud_reconsideracion.pdf/d103c3d6-89e1-751e-bbe0-459a5529c5bf", "t=1733400000000", true],
  ["/files/report.xlsx", "", true],
  ["/reportes/guia.pdf", "folio=10450", false], // a document generated from an input: an operation
  ["/SGT/Reportes/GuiaPDF.ashx", "folio=10450", false],
  ["/web/banco-central", "", false],
];
const RESULTS: [any, boolean][] = [
  [{ json: [{ fecha: "", data: "0" }] }, false],
  [{ json: [{ fecha: "2026-12-05", data: "943,12" }] }, true],
  [{ status: 200, text: "" }, false],
  [{ title: "Indicadores", tables: [[{ a: "1" }]], text: "" }, true],
  [{ title: "x", tables: [], text: "Dólar observado 943,12 al 05-12-2026" }, true],
  [{ file: "Guia_10453.pdf", bytes: 1200 }, true],
];
const PAGES: [string, boolean][] = [
  ["<html><head><META NAME=\"robots\" CONTENT=\"noindex,nofollow\"><script src=\"/_Incapsula_Resource?SWJIYLWA=719d34d31c8e3a6e6fffd425f7e032f3\"></script></head><body></body></html>", true],
  ["<html><body>Request unsuccessful. Incapsula incident ID: 123-456</body></html>", true],
  ["<html><head><title>Just a moment...</title></head><body><script>window._cf_chl_opt={}</script></body></html>", true],
  ["<html><head><title>Banco Central</title><script src=\"/_Incapsula_Resource?SWJIYLWA=1\"></script></head><body>" + "<p>contenido</p>".repeat(400) + "</body></html>", false],
];
const MSGS = ["Notas NC: No corresponde", "(1) Valor provisorio", "Fuente: Banco Central", "Debe seleccionar un año", "Guía N° 10455 creada correctamente."];

test("published documents with only a cache buster are static; documents from inputs are not", () => {
  for (const [p, q, want] of DOCS) assert.equal(U.staticDocument(p, q), want, p);
});
test("empty or trivial results are not evidence", () => {
  for (const [r, want] of RESULTS) assert.equal(U.substantive(r), want, JSON.stringify(r));
});
test("anti-bot challenge pages are recognized; a normal page with the injected script is not", () => {
  for (const [p, want] of PAGES) assert.equal(U.antibotChallenge(p), want, p.slice(0, 60));
});
test("footnotes are not messages about the result", () => {
  assert.deepEqual(U.userMessages(MSGS), ["Debe seleccionar un año", "Guía N° 10455 creada correctamente."]);
});
test("an image-button postback to the same page that shows data and no message is a read", () => {
  const page = "<html><table><tr><th>Fecha</th><th>Valor</th></tr><tr><td>1</td><td>2</td></tr><tr><td>3</td><td>4</td></tr></table>" +
    "<div class=\"notas\">Notas NC: No corresponde</div></html>";
  const c: any = { method: "POST", url: "https://si3.example.cl/Serie.aspx", referer: "https://si3.example.cl/Serie.aspx?gcode=X",
    status: 200, res_mime: "text/html", res_text: page, req_body: { "__VIEWSTATE": "x", "DrDwnFechas": "2025", "imgButInicio.x": "5", "imgButInicio.y": "7" } };
  assert.equal(imagePostback(c), true);
  assert.equal(imagePostback({ ...c, res_text: page.replace("Notas NC", "Registro guardado").replace("notas", "mensaje") }), false, "a confirmation means a write");
  assert.equal(imagePostback({ ...c, req_body: { "__VIEWSTATE": "x", "btnGuardar": "Guardar" } }), false, "not an image button");
});
test("the Python helpers answer like the TypeScript ones", () => {
  const py = `
import json, sys
sys.path.insert(0, ${JSON.stringify(join(ROOT, "..", "mapping"))})
import universal as U
d = json.load(sys.stdin)
print(json.dumps({"docs": [U.static_document(p, q) for p, q, _ in d["docs"]], "results": [U.substantive(r) for r, _ in d["results"]],
  "pages": [U.antibot_challenge(p) for p, _ in d["pages"]], "msgs": U.user_messages(d["msgs"])}))`;
  const r = spawnSync("python3", ["-c", py], { input: JSON.stringify({ docs: DOCS, results: RESULTS, pages: PAGES, msgs: MSGS }), encoding: "utf8" });
  if (r.status !== 0 && /not found|ENOENT/.test(String(r.error || ""))) return; // no python: nothing to compare
  assert.equal(r.status, 0, r.stderr);
  const got = JSON.parse(r.stdout);
  assert.deepEqual(got.docs, DOCS.map((x) => x[2]));
  assert.deepEqual(got.results, RESULTS.map((x) => x[1]));
  assert.deepEqual(got.pages, PAGES.map((x) => x[1]));
  assert.deepEqual(got.msgs, U.userMessages(MSGS));
});

// ---------------------------------------------------------------- review of PR 7: writes must never pass as reads
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { baseline, formEffect } from "../src/core/mapper.js";
import { explore, safeForm } from "../src/explore/explore.js";
import { runOperation } from "../src/mastra/tools.js";

const FORMS: [any, "read" | "write"][] = [
  [{ id: "frmAnular", action: "https://x.cl/cotizaciones/anular", method: "POST", submits: ["Anular"], fields: [{ name: "nro_cotizacion", type: "text" }] }, "write"],
  [{ id: "", action: "https://x.cl/cotizaciones/nueva", method: "POST", submits: ["Solicitar cotización"], fields: [{ name: "email", type: "email" }] }, "write"],
  [{ id: "frmBuscar", action: "https://x.cl/clientes", method: "POST", submits: ["Buscar"], fields: [{ name: "rut", type: "text" }] }, "read"],
  [{ id: "", action: "https://x.cl/indicadores", method: "POST", submits: ["Calcular"], fields: [{ name: "monto", type: "text" }] }, "read"],
];
test("an unexecuted form that destroys or saves is never read, whatever read-like words its fields carry", () => {
  for (const [f, want] of FORMS) assert.equal(formEffect(f, f.fields), want, f.submits[0]);
  const py = `
import json, sys
sys.path.insert(0, ${JSON.stringify(join(ROOT, "..", "mapping"))})
import mapper as M
print(json.dumps([M.form_effect(f, f["fields"]) for f in json.load(sys.stdin)]))`;
  const r = spawnSync("python3", ["-c", py], { input: JSON.stringify(FORMS.map((x) => x[0])), encoding: "utf8" });
  if (r.error) return;
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), FORMS.map((x) => x[1]));
});
test("safe mode submits only POST forms that say they search or calculate, never ones whose button saves or requests", () => {
  for (const [f, want] of FORMS) assert.equal(safeForm(f), want === "read", f.submits[0]);
  assert.equal(safeForm({ id: "", action: "https://x.cl/cotizacion/guardar", method: "POST", submits: ["Guardar"], fields: [{ name: "q" }] }), false);
  assert.equal(safeForm({ id: "", action: "https://x.cl/s", method: "POST", submits: ["Ir"], fields: [{ name: "q" }] }), true, "a search box");
});

test("the TypeScript explorer delegates crawl rules and budgets to the shell explorer engine", async t => {
  const shared = createRequire(import.meta.url)("../../mapping/explore.js");
  const options = { url:"https://example.com", outDir:"capture", maxPages:1, maxSteps:4, maxSeconds:25,
    task:"Search records by name", actions:"Search records", headed:true };
  const result = { outDir:options.outDir, pages:1, visited:[options.url], forms:1, unsubmitted:0, loggedIn:false, scrubbed:0 };
  const delegate = t.mock.method(shared,"explore",(actual, engine) => {
    assert.deepEqual(actual,options);
    assert.equal(typeof engine.chromium.launch,"function");
    return Promise.resolve(result);
  });
  assert.equal(await explore(options),result);
  assert.equal(delegate.mock.callCount(),1);
});
test("a POST whose path says it saves is not a query even if the path names a quote or a search", () => {
  const call = (url: string) => ({ method: "POST", url, polling: false, sends_secret: false, req_body: { x: "1" }, res_json: null, res_hdr: {}, res_mime: "text/html",
    status: 200, res_text: "", referer: null, ui_action: null, ui_effect: null } as any);
  assert.equal(baseline(call("https://x.cl/cotizaciones/guardar"), []).role, "business_write");
  assert.equal(baseline(call("https://x.cl/busqueda/eliminar"), []).role, "business_write");
  assert.equal(baseline(call("https://x.cl/clientes/buscar"), []).role, "business_read");
});
test("run-operation refuses a write named without its intent: prefix unless the caller allowed writes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dadi-sites-"));
  const prev = process.env.DADI_SITES;
  try {
    mkdirSync(join(dir, "demo"), { recursive: true });
    writeFileSync(join(dir, "demo", "replay.json"), JSON.stringify({ id: "demo", origin: "http://127.0.0.1:9", operations: {
      act_4: { action_id: "act_4", action: "intent: void guide", effect: "write", verb: "delete", inputs: {}, steps: [{ method: "POST", url: "http://127.0.0.1:9/x", fields: {} }] } } }));
    process.env.DADI_SITES = dir;
    const ctx = { requestContext: { get: (k: string) => (k === "allowWrites" ? false : undefined) } };
    for (const op of ["void guide", "intent: void guide", "act_4", "void_guide"]) {
      const r: any = await (runOperation as any).execute({ site: "demo", op }, ctx);
      assert.equal(r.ok, false, op);
      assert.match(String(r.result), /did not allow writes/, op);
    }
  } finally {
    if (prev === undefined) delete process.env.DADI_SITES; else process.env.DADI_SITES = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- review of PR 7, round 2: values, language, telemetry, ids, verify
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { loadEnv } from "../src/core/envfile.js";
import * as R from "../src/core/registry.js";
import { isLanguageLink } from "../src/explore/explore.js";
import { verify as runnerVerify } from "../src/runner/runner.js";

const MAPPING = join(ROOT, "..", "mapping");
const py = (code: string, input: unknown) => {
  const r = spawnSync("python3", ["-c", `import json, sys\nsys.path.insert(0, ${JSON.stringify(MAPPING)})\n${code}`], { input: JSON.stringify(input), encoding: "utf8" });
  if (r.error) return undefined; // no python: nothing to compare
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};

const ENV_LINES = ["DADI_T_EMPTY=            # OpenAI Decisions API, model gpt-6-luna (primary)", "DADI_T_QUOTED=\"abc def\"  # a comment", "DADI_T_SINGLE='x#y'",
  "DADI_T_HASH=abc#def", "DADI_T_SPACED=  value  # trailing", "export DADI_T_EXPORT=1"];
const ENV_WANT: Record<string, string | undefined> = { DADI_T_EMPTY: undefined, DADI_T_QUOTED: "abc def", DADI_T_SINGLE: "x#y", DADI_T_HASH: "abc#def",
  DADI_T_SPACED: "value", DADI_T_EXPORT: "1" };
test(".env: an empty value followed by a comment stays empty, and a comment after a quoted value is dropped (both loaders)", () => {
  const dir = mkdtempSync(join(tmpdir(), "dadi-env-"));
  try {
    const p = join(dir, ".env");
    writeFileSync(p, ENV_LINES.join("\n") + "\n");
    for (const k of Object.keys(ENV_WANT)) delete process.env[k];
    loadEnv([p]);
    for (const [k, v] of Object.entries(ENV_WANT)) assert.equal(process.env[k], v, k);
    const got = py(`import os, envfile\nenvfile.load([sys.stdin.read().strip('"')])\nprint(json.dumps({k: os.environ.get(k) for k in ${JSON.stringify(Object.keys(ENV_WANT))}}))`, p);
    if (got) for (const [k, v] of Object.entries(ENV_WANT)) assert.equal(got[k] ?? undefined, v, `python ${k}`);
  } finally {
    for (const k of Object.keys(ENV_WANT)) delete process.env[k];
    rmSync(dir, { recursive: true, force: true });
  }
});

const LANG: [string, string, string, number, boolean][] = [
  ["POST", "/guias/guardar.php", "lang=es", 302, false], // a Post/Redirect/Get submit on a portal that keeps ?lang=es
  ["GET", "/guias/ver.php", "id=9&lang=es", 302, false],
  ["GET", "/inicio.php", "lang=en", 302, true],
  ["GET", "/inicio.php", "lang=en&redirect=%2Fguias", 302, true],
  ["GET", "/inicio.php", "lang=en", 200, false],
  ["POST", "/c/portal/update_language", "p_l_id=1&languageId=en_US", 302, true], // the path says so
];
test("a language switch is a GET redirect whose query only names the language (or the path says so)", () => {
  for (const [m, p, q, s, want] of LANG) assert.equal(U.languageSwitch(m, p, q, s), want, `${m} ${p}?${q}`);
  const got = py("import universal as U\nprint(json.dumps([U.language_switch(m, p, q, s) for m, p, q, s, _ in json.load(sys.stdin)]))", LANG);
  if (got) assert.deepEqual(got, LANG.map((x) => x[4]));
});

const BEACONS: [Record<string, any>, boolean][] = [
  [{ rut: "", dv: "", nro: "12", tipo: "1", cant: "3", fec: "", obs: "", id: "7" }, false], // a legacy form with blanks
  [{ t0: "1", dns: "12", tcp: "30", req: "88", res: "91", dom: "300", load: "512", fp: "640" }, true],
  [{ a: null, b: null, c: null, d: null, e: "1", f: "2", g: "3", h: "4" }, false],
];
test("telemetry beacons have numeric values: blank fields never count as numbers", () => {
  for (const [p, want] of BEACONS) assert.equal(U.timingBeacon(p), want, JSON.stringify(p));
  const got = py("import universal as U\nprint(json.dumps([U.timing_beacon(p) for p, _ in json.load(sys.stdin)]))", BEACONS);
  if (got) assert.deepEqual(got, BEACONS.map((x) => x[1]));
});

test("a recorded JSON response that is a scalar does not break the outcome evidence (python)", () => {
  const c = { status: 200, res_mime: "application/json", res_size: 1, res_text: "5", res_hdr: {}, res_json: 5 };
  const got = py("import mapper as M\nc = json.load(sys.stdin)\nprint(json.dumps(M.response_evidence(c, {})))", c);
  if (got) assert.equal(got.status, 200);
});

test("links that keep the page's own ?lang= are followed; links to another language are not", () => {
  const start = "https://portal.example/inicio.php?lang=es";
  assert.equal(isLanguageLink("https://portal.example/x.php?id=3&lang=es", "Guías", "", "es", start), false);
  assert.equal(isLanguageLink("https://portal.example/x.php?id=3&lang=es", "Guías", "", "", start), false, "the start URL's language");
  assert.equal(isLanguageLink("https://portal.example/inicio.php?lang=en", "Guides", "", "es", start), true);
  assert.equal(isLanguageLink("https://portal.example/c/portal/update_language?languageId=en_US", "", "", "es", start), true);
  assert.equal(isLanguageLink("https://portal.example/x.php?lang=es", "x", "", "", "https://portal.example/inicio.php"), false, "current language unknown");
  assert.equal(isLanguageLink("https://portal.example/en/about", "About", "", "", "https://portal.example/inicio.php"), true);
  assert.equal(isLanguageLink("https://portal.example/x.php", "English", "", "es", start), true);
});

test("registry: a form seen in safe mode and the same request once submitted keep one id; the same portal with or without its port is one site", () => {
  const steps = [
    { site: "portal.example", it: { name: "Guardar (Guías)", verb: "write", named: false, signature: "portal_example__write_guias_guardar_btn_guardar", fingerprint: "f1" } },
    { site: "portal.example", it: { name: "Guardar guía", verb: "create", named: true, signature: "portal_example__create_guias_guardar_btn_guardar", fingerprint: "f2" } },
    { site: "portal.example", it: { name: "Guardar (Guías)", verb: "write", named: false, signature: "portal_example__write_guias_guardar_btn_guardar", fingerprint: "f1" } },
    { site: "portal.example", it: { name: "Actualizar guía", verb: "update", named: true, signature: "portal_example__update_guias_guardar_btn_guardar", fingerprint: "f3" } },
    { site: "127.0.0.1:8770", it: { name: "submit form", verb: "submit", named: true, signature: "a", fingerprint: "f4" } },
    { site: "127.0.0.1-8770", it: { name: "submit form", verb: "submit", named: true, signature: "handoff:submit form", fingerprint: "f4" } },
  ];
  const reg: R.Registry = { format: "dadi.action_registry/1", next_id: 1, actions: {} };
  const ids = steps.map((s) => R.assign(reg, s.site, [s.it])[0].action_id);
  assert.deepEqual(ids, ["act_1", "act_1", "act_1", "act_2", "act_3", "act_3"]);
  assert.equal(reg.actions.act_1.verb, "create", "the submitted form's verb is now known");
  const got = py(`import registry as R
reg = {"format": "dadi.action_registry/1", "next_id": 1, "actions": {}}
print(json.dumps([R.assign(reg, s["site"], [s["it"]])[0]["action_id"] for s in json.load(sys.stdin)]))`, steps);
  if (got) assert.deepEqual(got, ids);
});

test("dadi-run verify never calls a form the explorer did not submit 'verified': nothing recorded to compare with", async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(req.method === "GET" ? "<html><head><title>Buscar</title></head><body><form method=\"post\" action=\"/buscar\"><input name=\"q\"><input type=\"submit\" value=\"Buscar\"></form></body></html>"
      : "<html><head><title>Otra cosa</title></head><body><table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr><tr><td>3</td><td>4</td></tr></table></body></html>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const origin = `http://127.0.0.1:${(server.address() as any).port}`;
  const dir = mkdtempSync(join(tmpdir(), "dadi-verify-"));
  try {
    const replay = { id: "demo", origin, operations: {
      buscar: { action_id: "act_9", action: "Buscar (Buscar)", effect: "read", verb: "read", unverified: true, inputs: { q: { field: "q", location: "form", label: "q", targets: [], sample: null } },
        form: { page: `${origin}/buscar`, method: "POST", action: "/buscar", button: "Buscar" }, steps: [] } } };
    const p = join(dir, "replay.json");
    writeFileSync(p, JSON.stringify(replay));
    const { summary } = await runnerVerify("demo", { replay: p, allowWrites: true });
    assert.equal(summary.operations.buscar.status, "ran_without_evidence", JSON.stringify(summary.operations.buscar));
    // async: the fixture server answers from this process, so a synchronous spawn would block it
    const r = await new Promise<{ error?: Error; out: string }>((done) => {
      const c = spawn("python3", [join(MAPPING, "dadi_run.py"), "verify", "--site", "demo", "--replay", p, "--allow-writes"]);
      let out = "";
      c.stdout.on("data", (d) => (out += d));
      c.stderr.on("data", (d) => (out += d));
      c.on("error", (error) => done({ error, out }));
      c.on("close", () => done({ out }));
    });
    if (!r.error) {
      const v = JSON.parse(readFileSync(join(dir, "verification.json"), "utf8"));
      assert.equal(v.operations.buscar.status, "ran_without_evidence", r.out);
    }
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
