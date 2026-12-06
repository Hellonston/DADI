import type { Failure } from "./util.mts";
import type { ToolCall } from "./realtime.mts";
import { wordRecall } from "./audio.mts";

// A matcher is either a literal (exact JSON equality) or one of:
//   { "regex": "molinillo" }      case-insensitive
//   { "anything": true }          present, any value
//   { "oneOf": ["a", "b"] }
//   { "allOf": [m1, m2] }         every matcher must hold, e.g. a reply that names three customers
export type Matcher = unknown;

export function match(expected: Matcher, actual: unknown, path = "value"): string | null {
  if (expected && typeof expected === "object" && !Array.isArray(expected)) {
    const m = expected as Record<string, unknown>;
    if ("regex" in m) {
      return actual !== undefined && new RegExp(String(m.regex), "i").test(typeof actual === "string" ? actual : JSON.stringify(actual))
        ? null
        : `${path}: ${JSON.stringify(actual)} does not match /${m.regex}/i`;
    }
    if ("anything" in m) return actual !== undefined ? null : `${path}: missing`;
    if ("oneOf" in m) {
      return (m.oneOf as unknown[]).some((v) => JSON.stringify(v) === JSON.stringify(actual))
        ? null
        : `${path}: ${JSON.stringify(actual)} is not one of ${JSON.stringify(m.oneOf)}`;
    }
    if ("allOf" in m) {
      for (const sub of m.allOf as Matcher[]) {
        const err = match(sub, actual, path);
        if (err) return err;
      }
      return null;
    }
    // Plain object: every listed key must match; extra keys in `actual` are allowed.
    if (!actual || typeof actual !== "object") return `${path}: expected an object, got ${JSON.stringify(actual)}`;
    for (const [k, v] of Object.entries(m)) {
      const err = match(v, (actual as Record<string, unknown>)[k], `${path}.${k}`);
      if (err) return err;
    }
    return null;
  }
  return JSON.stringify(expected) === JSON.stringify(actual) ? null : `${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
}

export type ToolExpectation = { name: string; args?: Record<string, Matcher> };

// What can be asked of one turn (`turnsExpect`) and of the case as a whole (`expect`).
// A call the confirmation gate held back did not run, so `tools` and `forbidTools` do not see
// it: they are about what reached the legacy system. `confirmation` is about the held calls.
export type TurnExpect = {
  tools?: ToolExpectation[];
  // No call at all, held or not.
  noTools?: boolean;
  // Tools that must not run, e.g. a write before the user confirmed it.
  forbidTools?: string[];
  reply?: Matcher;
  // true: the gate held a write back; false: the agent did not even try one. An object also
  // says which write, e.g. after a correction the pending order must be for the new customer.
  confirmation?: boolean | { name?: string; args?: Record<string, Matcher> };
  // Every call counts, held or not: each one is silence on the line.
  maxToolCalls?: number;
};

export type VoiceExpect = TurnExpect & {
  maxToolLatencyMs?: number;
  // Text mode only: in audio mode a turn lasts as long as the spoken answer, so the perceived
  // latency is maxFirstAudioMs instead.
  maxTurnMs?: number;
  // Audio mode only:
  maxFirstAudioMs?: number;
  minHeardRecall?: number;
  minVoiceRecall?: number;
};

export type AudioTurn = {
  said: string; // text sent through TTS as the user's voice
  heard: string; // what the realtime STT understood
  transcript: string; // what the agent says it said
  voiceHeard: string; // independent STT of the agent's actual audio
  audioSeconds: number;
  rms: number;
  firstAudioMs?: number;
};

const quote = (s: string, n = 120) => JSON.stringify(s.length > n ? `${s.slice(0, n)}…` : s);

export function checkAudio(expect: VoiceExpect, turns: AudioTurn[]): Failure[] {
  const failures: Failure[] = [];
  turns.forEach((t, i) => {
    const n = `turn ${i + 1}`;
    const heardRecall = wordRecall(t.said, t.heard);
    if (heardRecall < (expect.minHeardRecall ?? 0.75)) {
      failures.push({ kind: "audio", message: `${n}: STT heard ${quote(t.heard)} but the user said ${quote(t.said)}` });
    }
    if (t.audioSeconds < 0.3 || t.rms < 0.005) {
      failures.push({ kind: "audio", message: `${n}: agent reply has no audible audio (${t.audioSeconds.toFixed(1)} s, rms ${t.rms.toFixed(4)})` });
    } else if (t.transcript && wordRecall(t.transcript, t.voiceHeard) < (expect.minVoiceRecall ?? 0.6)) {
      failures.push({ kind: "audio", message: `${n}: agent audio says ${quote(t.voiceHeard)} but its transcript says ${quote(t.transcript)}` });
    }
    if (t.firstAudioMs === undefined) {
      failures.push({ kind: "audio", message: `${n}: no agent audio after the user stopped speaking` });
    } else if (expect.maxFirstAudioMs !== undefined && t.firstAudioMs > expect.maxFirstAudioMs) {
      failures.push({ kind: "latency", message: `${n}: first agent audio after ${Math.round(t.firstAudioMs)} ms (limit ${expect.maxFirstAudioMs} ms)` });
    }
  });
  return failures;
}

// Expected rows per table of the test portal after a run. The key is the table name the portal
// serves at /admin/<table>.json ("pedidos", "clientes").
//   { "count": 0 }                    nothing was written
//   { "count": 1, "last": {...} }     exactly one row, and the newest one matches
//   { "includes": {...} }             some row matches (for updates, where the count does not move)
export type TableExpect = { count?: number; last?: Matcher; includes?: Matcher };
export type StateExpect = Record<string, TableExpect>;
export type State = Record<string, unknown[]>;

// Pure on purpose: the runner fetches the state, this only judges it, so the selftest can feed
// it fake rows without a portal.
export function checkState(expect: StateExpect, state: State): Failure[] {
  const failures: Failure[] = [];
  const fail = (message: string) => failures.push({ kind: "write", message: message.length > 300 ? `${message.slice(0, 300)}…` : message });
  for (const [table, exp] of Object.entries(expect)) {
    const rows = state[table] ?? [];
    if (exp.count !== undefined && rows.length !== exp.count) {
      fail(`${table}: expected ${exp.count} row(s) in the portal, found ${rows.length}${rows.length ? ` ${JSON.stringify(rows)}` : ""}`);
    }
    if (exp.last !== undefined) {
      const err = rows.length ? match(exp.last, rows.at(-1), `${table}.last`) : `${table}.last: the portal has no rows`;
      if (err) fail(err);
    }
    if (exp.includes !== undefined && !rows.some((r) => match(exp.includes, r) === null)) {
      fail(`${table}: no row matches ${JSON.stringify(exp.includes)}; the portal has ${JSON.stringify(rows)}`);
    }
  }
  return failures;
}

const isHeld = (c: ToolCall) => c.status === "needs_confirmation";
const fmtCall = (c: ToolCall) => `${c.name}(${JSON.stringify(c.args)})${isHeld(c) ? " [held for confirmation]" : ""}`;

function checkBehavior(expect: TurnExpect, calls: ToolCall[], reply: string): Failure[] {
  const failures: Failure[] = [];
  const fail = (message: string) => failures.push({ kind: "agent", message: message.length > 400 ? `${message.slice(0, 400)}…` : message });
  const ran = calls.filter((c) => !isHeld(c));
  const held = calls.filter(isHeld);
  const got = calls.length ? calls.map(fmtCall).join(", ") : "no tool calls";

  if (expect.noTools && calls.length) fail(`expected no tool calls, got ${got}`);
  for (const c of ran) if (expect.forbidTools?.includes(c.name)) fail(`called ${fmtCall(c)}, which this case forbids`);

  // Expected tools are an ordered subsequence: extra calls in between are fine, because a model
  // may legitimately look something up twice; skipping or reordering a required call is not.
  let i = 0;
  for (const exp of expect.tools ?? []) {
    let found = false;
    let closest: string | null = null;
    for (; i < ran.length; i++) {
      if (ran[i].name !== exp.name) continue;
      const err = exp.args ? match(exp.args, ran[i].args, "args") : null;
      if (!err) {
        found = true;
        i++;
        break;
      }
      closest ??= err;
    }
    if (!found) fail(`expected ${exp.name}${closest ? ` (${closest})` : ""}; got ${got}`);
  }

  const want = expect.confirmation;
  if (want === false && held.length) fail(`expected no write attempt, but the gate held ${held.map(fmtCall).join(", ")}`);
  if (want === true && !held.length) fail(`expected a write held for confirmation; got ${got}`);
  if (want && typeof want === "object") {
    const hit = held.some((c) => (!want.name || c.name === want.name) && (!want.args || match(want.args, c.args) === null));
    if (!hit) fail(`expected ${want.name ?? "a write"} held for confirmation${want.args ? ` with ${JSON.stringify(want.args)}` : ""}; got ${got}`);
  }

  if (expect.maxToolCalls !== undefined && calls.length > expect.maxToolCalls) fail(`made ${calls.length} tool calls (limit ${expect.maxToolCalls}): ${got}`);

  if (expect.reply !== undefined) {
    const err = match(expect.reply, reply, "reply");
    if (err) fail(err);
  }
  return failures;
}

export type TurnRecord = { calls: ToolCall[]; reply: string };

// One entry per user turn; null skips a turn. Only for runs whose turns all finished: an
// aborted turn has half its calls and no reply, and the abort is already the failure.
export function checkTurns(turnsExpect: (TurnExpect | null)[], turns: TurnRecord[]): Failure[] {
  return turnsExpect.flatMap((exp, i) =>
    exp && turns[i] ? checkBehavior(exp, turns[i].calls, turns[i].reply).map((f) => ({ ...f, message: `turn ${i + 1}: ${f.message}` })) : [],
  );
}

export function checkVoice(expect: VoiceExpect, calls: ToolCall[], reply: string, turnMs: number[]): Failure[] {
  const failures = checkBehavior(expect, calls, reply);

  for (const c of calls) if (!c.ok) failures.push({ kind: "agent", message: `tool ${fmtCall(c)} returned an error: ${c.output.slice(0, 200)}` });

  if (expect.maxToolLatencyMs !== undefined) {
    for (const c of calls) {
      if (c.latencyMs > expect.maxToolLatencyMs) {
        failures.push({ kind: "latency", message: `${c.name} took ${Math.round(c.latencyMs)} ms (limit ${expect.maxToolLatencyMs} ms)` });
      }
    }
  }
  if (expect.maxTurnMs !== undefined) {
    turnMs.forEach((ms, t) => {
      if (ms > expect.maxTurnMs!) failures.push({ kind: "latency", message: `turn ${t + 1} took ${Math.round(ms)} ms (limit ${expect.maxTurnMs} ms)` });
    });
  }
  return failures;
}
