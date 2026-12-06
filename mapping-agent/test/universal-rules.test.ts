// Universal rules added after the bcentral.cl run (both implementations): published documents are static, anti-bot pages and
// empty or trivial results are not evidence, footnotes are not errors, image-button postbacks that only show data are reads.
// The Python helpers must answer exactly like the TypeScript ones.
//   npx tsx --test test/universal-rules.test.ts
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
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
