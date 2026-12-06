// Confirmation gate for write tools. A prompt rule ("confirm before you write") is not enough
// on a phone call: the STT mishears names and the model acts on its first guess. So the first
// call to a write tool is answered here, without running it, with the data to read back; the
// tool only runs when the agent repeats the same call after the user has spoken again.
//
// The runner and the live relay share this file, so a case verifies the exact behavior a caller
// gets. It knows no tool names: what is a write comes from the MCP annotations.
import { isWriteTool, type McpTool, type ToolResult } from "./mcp.mts";

// A "yes" two turns later still counts, because a cough the VAD took for a turn or a "¿cómo?"
// must not force the whole read-back again. Later than that, the agent may be acting on a
// request the user dropped, so the call is treated as new.
export const CONFIRM_WITHIN_TURNS = 2;

// What the agent receives instead of the tool's result. The instruction is agent-facing copy,
// so it is in the agent's language.
export type Held = {
  status: "needs_confirmation";
  tool: string;
  args: Record<string, unknown>;
  // Display names of the records the args point to, as the portal wrote them in a search result.
  names?: Record<string, string>;
  // Present when the user never said that name as it is stored: the agent must ask about it.
  verify_name?: string;
  instruction: string;
};

type Entity = { id: string; name: string; source: string };

const fold = (s: string) => s.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
const words = (s: string) => fold(s).replace(/[^a-z0-9]+/g, " ").trim();

// Nobody says the legal suffix out loud ("Acme", not "ACME LTDA"), and articles are filler. Left
// in, they made every customer look "not exactly what the user said", so the agent asked
// "¿Quisiste decir…?" on every call and then misread the user's "no, solo Acme" as a rejection.
const LEGAL_SUFFIX = new Set(["ltda", "limitada", "spa", "sa", "eirl", "cia", "compania", "sociedad", "inc", "llc"]);
const FILLER = new Set(["el", "la", "los", "las", "de", "del", "y", "para", "un", "una", "al"]);
const coreWords = (s: string) => words(s).split(" ").filter((w) => w.length > 1 && !LEGAL_SUFFIX.has(w) && !FILLER.has(w));

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length];
}

export type NameMatch = "exacta" | "parecida" | "ninguna";

// Decided by code, not by the model: in live calls the model judged "Acme" vs "ACME LTDA" as a
// mismatch and then contradicted its own search result. Exact means every distinctive word of the
// stored name was said; similar allows the STT slips seen on calls ("Sub" for "Sur", "Acomet" for
// "Acme"), which are worth a question but not a silent guess.
export function nameMatch(stored: string, said: string): NameMatch {
  const name = coreWords(stored);
  const heard = coreWords(said);
  if (!name.length || !heard.length) return "ninguna";
  if (name.every((w) => heard.includes(w))) return "exacta";
  const close = (a: string, b: string) => editDistance(a, b) <= (Math.max(a.length, b.length) >= 6 ? 2 : 1);
  const hits = name.filter((w) => heard.some((h) => h === w || close(w, h))).length;
  return hits / name.length >= 0.5 ? "parecida" : "ninguna";
}

// Added to a read tool's output so the agent reads the verdict instead of judging names itself.
// Only names the user actually referred to are listed; a plain "list all" adds nothing.
export function annotateNames(output: string, entities: Entity[], said: string): string {
  if (!said) return output;
  let root: unknown;
  try {
    root = JSON.parse(output);
  } catch {
    return output;
  }
  if (!root || typeof root !== "object" || Array.isArray(root)) return output;
  const seen = new Set<string>();
  const verdicts: { nombre: string; coincidencia: NameMatch; que_hacer: string }[] = [];
  for (const e of entities) {
    if (seen.has(e.name)) continue;
    seen.add(e.name);
    const m = nameMatch(e.name, said);
    if (m === "exacta") verdicts.push({ nombre: e.name, coincidencia: m, que_hacer: "Es el cliente que nombró el usuario. No preguntes por el nombre." });
    if (m === "parecida") verdicts.push({ nombre: e.name, coincidencia: m, que_hacer: `Pregunta "¿Quisiste decir ${e.name}?" antes de seguir.` });
  }
  if (!verdicts.length) return output;
  // An exact match makes the similar ones noise: "Acme" must not trigger a question about another customer.
  const exact = verdicts.filter((v) => v.coincidencia === "exacta");
  return JSON.stringify({ ...(root as Record<string, unknown>), nombres_vs_usuario: exact.length ? exact : verdicts });
}

// Two calls are the same write when they differ only in what a model varies between attempts:
// key order, casing, stray spaces, and 5 against "5".
export function argsKey(args: Record<string, unknown>): string {
  const canon = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canon);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, canon(x)]));
    }
    return typeof v === "string" || typeof v === "number" ? String(v).trim().toLowerCase() : v;
  };
  return JSON.stringify(canon(args));
}

// Finds "this id is called that" pairs in a read tool's output, in the two shapes results come
// in: a link whose URL carries an id (what a scraped page gives) and a JSON record with an id
// and a name. `source` keeps where the pair came from, to tell a customer 1 from an order 1.
export function entitiesIn(output: string, tool: string): Entity[] {
  let root: unknown;
  try {
    root = JSON.parse(output);
  } catch {
    return [];
  }
  const found: Entity[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    if (typeof o.href === "string" && typeof o.text === "string" && o.text.trim()) {
      try {
        const url = new URL(o.href, "http://relative.invalid");
        for (const [k, id] of url.searchParams) if (/id$/i.test(k) && id) found.push({ id, name: o.text.trim(), source: url.pathname });
      } catch {
        /* not a URL: nothing to learn from it */
      }
    }
    const name = o.name ?? o.nombre;
    if ((typeof o.id === "string" || typeof o.id === "number") && typeof name === "string" && name.trim()) {
      found.push({ id: String(o.id), name: name.trim(), source: tool });
    }
    Object.values(o).forEach(walk);
  };
  walk(root);
  return found;
}

// One per conversation: what is pending, and what the user has said, belong to a single call.
export class WriteGate {
  private writes: Set<string>;
  private turn = 0;
  private said: string[] = [];
  private entities: Entity[] = [];
  // One pending write per tool: a corrected call replaces the one the user rejected, so a later
  // "sí" can never run the old arguments.
  private pending = new Map<string, { key: string; turn: number }>();

  constructor(tools: McpTool[]) {
    this.writes = new Set(tools.filter(isWriteTool).map((t) => t.name));
  }

  isWrite(name: string) {
    return this.writes.has(name);
  }

  // The user finished speaking. The transcript may be given later with `heard`: on a live call
  // the STT runs beside the model and often finishes after the turn was detected.
  userTurn(transcript?: string) {
    this.turn++;
    if (transcript) this.heard(transcript);
  }

  heard(transcript: string) {
    const w = words(transcript);
    if (w) this.said.push(w);
  }

  // Results of read tools are where the names of the records come from.
  observe(tool: string, output: string) {
    this.entities.push(...entitiesIn(output, tool));
  }

  private nameFor(arg: string, value: unknown): string | undefined {
    const m = /^(.*?)_?id$/i.exec(arg);
    if (!m || (typeof value !== "string" && typeof value !== "number")) return undefined;
    const kind = fold(m[1]);
    const id = String(value).trim();
    // Newest first: a later search is what the agent is acting on.
    return this.entities.findLast((e) => e.id === id && fold(e.source).includes(kind))?.name;
  }

  // The whole conversation counts, not only the last turn: a user who said "Acme" once and then
  // "sí" has named the customer.
  private userSaid(name: string) {
    return nameMatch(name, this.said.join(" ")) === "exacta";
  }

  lastSaid(): string {
    return this.said.at(-1) ?? "";
  }

  // Read results go to the agent with the name verdict against what the user just said.
  annotate(tool: string, output: string): string {
    return annotateNames(output, entitiesIn(output, tool), this.lastSaid());
  }

  // True when `check` would answer instead of running the tool. The live relay asks first, to
  // wait for a late transcript only when the answer is going to use it.
  willHold(name: string, args: Record<string, unknown>) {
    if (!this.writes.has(name)) return false;
    const p = this.pending.get(name);
    return !(p && p.key === argsKey(args) && this.turn > p.turn && this.turn - p.turn <= CONFIRM_WITHIN_TURNS);
  }

  // Returns what to answer instead of running the tool, or null when the call may run.
  check(name: string, args: Record<string, unknown>): Held | null {
    if (!this.willHold(name, args)) {
      this.pending.delete(name);
      return null;
    }
    const key = argsKey(args);
    const before = this.pending.get(name);
    // The agent insisting before the user answered: seen in runs as three identical calls in a
    // row, each one more silence. It is told to stop calling and ask.
    const insisting = before?.key === key && before.turn === this.turn;
    this.pending.set(name, { key, turn: this.turn });

    const names: Record<string, string> = {};
    for (const [k, v] of Object.entries(args)) {
      const n = this.nameFor(k, v);
      if (n) names[k] = n;
    }
    const all = Object.values(names);
    const verify = all.find((n) => !this.userSaid(n));
    const full = all.length ? ` usando el nombre completo (${all.map((n) => `"${n}"`).join(", ")})` : "";
    const ask = verify
      ? `El usuario no dijo exactamente "${verify}": pregúntale "¿Quisiste decir ${verify}?" y, en la misma respuesta, léele los datos y pregúntale si confirma.`
      : `Lee estos datos al usuario${full} y pregúntale si confirma.`;
    const instruction = insisting
      ? "Sigue sin guardarse nada: falta la respuesta del usuario. No vuelvas a llamar la tool en este turno; hazle la pregunta de confirmación y espera a que conteste."
      : `No se guardó nada todavía. ${ask} Solo si dice que sí, vuelve a llamar la tool con los mismos argumentos. Si corrige algo, busca de nuevo y llama la tool con los datos corregidos.`;
    return { status: "needs_confirmation", tool: name, args, ...(all.length ? { names } : {}), ...(verify ? { verify_name: verify } : {}), instruction };
  }
}

// The one way a tool call from the agent reaches the MCP server, for scripted cases and for
// live calls alike.
export async function callThroughGate(
  gate: WriteGate,
  call: (name: string, args: Record<string, unknown>) => Promise<ToolResult>,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const held = gate.check(name, args);
  if (held) return { ok: true, text: JSON.stringify(held), latencyMs: 0, status: "needs_confirmation" };
  const res = await call(name, args);
  if (gate.isWrite(name)) return { ...res, status: "confirmed" };
  if (!res.ok) return res;
  gate.observe(name, res.text);
  return { ...res, text: gate.annotate(name, res.text) };
}
