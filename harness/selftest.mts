// Proves the harness itself is trustworthy before anyone trusts its verdicts: it must pass good
// cases, fail bad ones with the right failure kind, and never hang. No ElevenLabs credits used.
//   npm test
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { checkAudio, checkState, checkVoice, match, type AudioTurn } from "./lib/check.mts";
import { pcmToWav, rms, seconds, silence, stripTags, wordRecall } from "./lib/audio.mts";
import { runConcurrency, runHarness, type Cases, type Options } from "./run.mts";
import type { ToolCall } from "./lib/realtime.mts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const cases = JSON.parse(await readFile(path.join(HERE, "cases.json"), "utf8")) as Cases;
const opts: Options = { level: "mcp", repeat: 2, concurrency: 2, minRate: 1, quiet: true };
delete process.env.MCP_URL;

let n = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  const t0 = performance.now();
  await fn();
  n++;
  console.log(`✓ ${name} (${Math.round(performance.now() - t0)} ms)`);
}

await test("real mcp cases pass against the fixture", async () => {
  const r = await runHarness(cases, opts);
  assert.deepEqual(r.setupFailures, []);
  assert.equal(r.exitCode, 0);
  assert.equal(r.reports.length, cases.mcpCases.length);
  for (const c of r.reports) assert.equal(c.passed, 2, c.id);
});

await test("a wrong expectation is reported as an agent failure (exit 1)", async () => {
  const bad = { ...cases, mcpCases: [{ ...cases.mcpCases[0], id: "bad", expect: { text: { regex: "ProductoQueNoExiste" } } }] };
  const r = await runHarness(bad, opts);
  assert.equal(r.exitCode, 1);
  assert.equal(r.reports[0].passed, 0);
  assert.equal(r.reports[0].runs[0].failures[0].kind, "agent");
});

await test("a slow tool is reported as a latency failure (exit 1)", async () => {
  process.env.FIXTURE_LATENCY_MS = "300";
  try {
    const slow = { ...cases, mcpCases: [{ ...cases.mcpCases[0], id: "slow", expect: { maxLatencyMs: 100 } }] };
    const r = await runHarness(slow, opts);
    assert.equal(r.exitCode, 1);
    assert.equal(r.reports[0].runs[0].failures[0].kind, "latency");
  } finally {
    delete process.env.FIXTURE_LATENCY_MS;
  }
});

await test("a case using a tool the server lacks is a contract failure (exit 2)", async () => {
  const missing = { ...cases, mcpCases: [{ ...cases.mcpCases[0], id: "missing", tool: "delete_everything" }] };
  const r = await runHarness(missing, opts);
  assert.equal(r.exitCode, 2);
  assert.ok(r.setupFailures.some((f) => f.kind === "contract" && f.message.includes("delete_everything")));
});

await test("an unreachable MCP server fails fast as infra (exit 2), no hang", async () => {
  process.env.MCP_URL = "http://127.0.0.1:9/mcp";
  try {
    const t0 = performance.now();
    const r = await runHarness(cases, opts);
    assert.equal(r.exitCode, 2);
    assert.equal(r.setupFailures[0].kind, "infra");
    assert.ok(performance.now() - t0 < 15_000, "should give up within the retry budget");
  } finally {
    delete process.env.MCP_URL;
  }
});

await test("voice check: ordered tools, args matchers, noTools, reply, latency", () => {
  const call = (name: string, args: Record<string, unknown>, latencyMs = 50, ok = true): ToolCall => ({ name, args, ok, latencyMs, output: "" });
  const exp = { tools: [{ name: "search_products", args: { q: { regex: "chemex" } } }, { name: "get_product_details" }], reply: { regex: "54[.,]?990" } };

  assert.deepEqual(checkVoice(exp, [call("search_products", { q: "Chemex 6" }), call("get_product_details", { product_id: "x" })], "Cuesta $54.990", [1000]), []);
  // An extra lookup in between is allowed.
  assert.deepEqual(checkVoice(exp, [call("search_products", { q: "chemex" }), call("list_stores", {}), call("get_product_details", {})], "54990", [1]), []);
  // Wrong order is not.
  assert.equal(checkVoice(exp, [call("get_product_details", {}), call("search_products", { q: "chemex" })], "54990", [1]).length, 1);
  // Wrong argument names the offending value.
  const wrongArg = checkVoice(exp, [call("search_products", { q: "molinillo" }), call("get_product_details", {})], "54990", [1]);
  assert.match(wrongArg[0].message, /molinillo/);
  assert.equal(checkVoice({ noTools: true }, [call("list_stores", {})], "hola", [1])[0].kind, "agent");
  assert.equal(checkVoice({ maxToolLatencyMs: 100 }, [call("list_stores", {}, 250)], "", [1])[0].kind, "latency");
  assert.equal(checkVoice({ maxTurnMs: 1000 }, [], "", [500, 1500])[0].kind, "latency");
  assert.equal(checkVoice({}, [call("get_product_details", {}, 10, false)], "", [1])[0].kind, "agent");
  // A forbidden tool fails the run even when everything else is right; other tools stay allowed.
  assert.deepEqual(checkVoice({ forbidTools: ["crear_pedido"] }, [call("buscar", { q: "acme" })], "", [1]), []);
  const forbidden = checkVoice({ forbidTools: ["crear_pedido"] }, [call("buscar", { q: "x" }), call("crear_pedido", { cliente_id: "9" })], "", [1]);
  assert.equal(forbidden.length, 1);
  assert.equal(forbidden[0].kind, "agent");
  assert.match(forbidden[0].message, /crear_pedido/);
});

await test("state check: count, last row, includes, and mismatches are write failures", () => {
  const order = { id: 1, cliente_id: "1", cliente: "ACME LTDA", producto: "tornillos", cantidad: 5 };
  const want = { pedidos: { count: 1, last: { cliente_id: "1", producto: { regex: "tornillo" }, cantidad: 5 } } };
  assert.deepEqual(checkState(want, { pedidos: [order] }), []);
  // The agent said "done" but nothing was stored: both the count and the missing row are reported.
  const missing = checkState(want, { pedidos: [] });
  assert.deepEqual(missing.map((f) => f.kind), ["write", "write"]);
  assert.match(missing[0].message, /expected 1 row\(s\).*found 0/);
  // Stored, but for the wrong customer or with the quantity as text.
  assert.match(checkState(want, { pedidos: [{ ...order, cliente_id: "2" }] })[0].message, /pedidos\.last\.cliente_id/);
  assert.match(checkState(want, { pedidos: [{ ...order, cantidad: "5" }] })[0].message, /pedidos\.last\.cantidad/);
  // Only the newest row is compared: an older matching order does not excuse a wrong last one.
  assert.equal(checkState({ pedidos: { last: { producto: "tornillos" } } }, { pedidos: [order, { ...order, id: 2, producto: "clavos" }] }).length, 1);
  // "Must not write": zero rows passes, any row fails and shows what was written.
  assert.deepEqual(checkState({ pedidos: { count: 0 } }, { pedidos: [] }), []);
  const unwanted = checkState({ pedidos: { count: 0 } }, { pedidos: [order] });
  assert.equal(unwanted[0].kind, "write");
  assert.match(unwanted[0].message, /tornillos/);
  // A table the portal did not return counts as empty instead of crashing the run.
  assert.deepEqual(checkState({ pedidos: { count: 0 } }, {}), []);
  const clientes = [{ id: 1, telefono: "" }, { id: 2, telefono: "+56 9 1234 5678" }];
  assert.deepEqual(checkState({ clientes: { includes: { id: 2, telefono: { regex: "1234" } } } }, { clientes }), []);
  assert.equal(checkState({ clientes: { includes: { id: 1, telefono: { regex: "1234" } } } }, { clientes })[0].kind, "write");
});

await test("state checks need the test environment, and it runs one case at a time", async () => {
  assert.equal(runConcurrency({ testenv: true, concurrency: 5 }), 1);
  assert.equal(runConcurrency({ testenv: false, concurrency: 5 }), 5);
  // Against the fixture there is no portal to read, so the case must not silently pass.
  const stateful = { ...cases, mcpCases: [{ ...cases.mcpCases[0], id: "stateful", expectState: { pedidos: { count: 0 } } }] };
  const r = await runHarness(stateful, opts);
  assert.equal(r.exitCode, 2);
  assert.ok(r.setupFailures.some((f) => f.kind === "infra" && f.message.includes("--testenv")));
});

await test("audio helpers: wav header, rms, silence, word recall, tags", () => {
  const tone = Buffer.alloc(48_000);
  for (let i = 0; i < 24_000; i++) tone.writeInt16LE(Math.round(Math.sin(i / 10) * 8000), i * 2);
  const wav = pcmToWav(tone);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt32LE(24), 24_000);
  assert.equal(wav.length, 44 + tone.length);
  assert.equal(seconds(tone), 1);
  assert.ok(rms(tone) > 0.1);
  assert.equal(rms(silence(1)), 0);
  assert.equal(stripTags("[happy] Hola [laughs] amigo"), "Hola amigo");
  assert.equal(wordRecall("Busco un molinillo de café manual", "Hola, busco un molinillo de cafe manual."), 1);
  assert.ok(wordRecall("Busco un molinillo de café manual", "Quiero una prensa francesa") < 0.5);
  // Regression (2026-12-06 run): spelled-out price vs digits from STT must not count as a mismatch.
  assert.equal(wordRecall("Cuesta cincuenta y cuatro mil novecientos noventa pesos chilenos.", "Cuesta 54 990 pesos chilenos."), 1);
  assert.equal(wordRecall("Son treinta y nueve mil novecientos noventa pesos", "Son 39.990 pesos"), 1);
});

await test("audio check: misheard user, silent reply, voice/transcript mismatch, slow first audio", () => {
  const ok: AudioTurn = { said: "Busco un molinillo", heard: "Busco un molinillo.", transcript: "Tenemos el molinillo Hario", voiceHeard: "Tenemos el molinillo Hario.", audioSeconds: 3, rms: 0.08, firstAudioMs: 700 };
  assert.deepEqual(checkAudio({ maxFirstAudioMs: 2500 }, [ok]), []);
  assert.equal(checkAudio({}, [{ ...ok, heard: "Busco un martillo" }])[0].kind, "audio");
  assert.match(checkAudio({}, [{ ...ok, rms: 0.0001 }])[0].message, /no audible audio/);
  assert.match(checkAudio({}, [{ ...ok, voiceHeard: "Lo siento, no entendí la pregunta" }])[0].message, /transcript says/);
  assert.equal(checkAudio({ maxFirstAudioMs: 500 }, [ok])[0].kind, "latency");
  assert.match(checkAudio({}, [{ ...ok, firstAudioMs: undefined }])[0].message, /no agent audio/);
});

await test("matchers", () => {
  assert.equal(match({ regex: "café" }, "CAFÉ en grano"), null);
  assert.equal(match({ anything: true }, 0), null);
  assert.notEqual(match({ anything: true }, undefined), null);
  assert.equal(match({ oneOf: [1, 2] }, 2), null);
  assert.equal(match({ q: { regex: "x" } }, { q: "xyz", extra: 1 }), null);
  assert.notEqual(match(5, "5"), null);
  const three = { allOf: [{ regex: "acme" }, { regex: "ferreter[ií]a sur" }, { regex: "agr[ií]cola norte" }] };
  assert.equal(match(three, "Tenemos ACME LTDA, Ferretería Sur y Agrícola Norte."), null);
  assert.match(match(three, "Tenemos ACME LTDA y Ferretería Sur.") ?? "", /agr/);
});

console.log(`\nselftest: ${n} passed`);
