// Ambiguity detection, evaluated SEPARATELY from the gate on held-out cases: can a detector tell when the evidence cannot
// distinguish the claimed action from a plausible alternative (so a question is needed)? Its result never feeds the gate:
// a model's answer cannot override a failed acceptance check. Missed ambiguities and unnecessary questions are counted apart.
import { modelFor, post } from "../core/deciders.js";

export type AmbiguityCase = {
  id: string;
  claimed: { name: string; request: string; claim: "read" | "accepted" | "completed" };
  alternatives: { name: string; request: string }[];
  evidence: string[]; // what the handoff's independent evidence shows
  label: { ambiguous: boolean; why: string }; // held-out ground truth, written by a person
};
export type Detection = { ambiguous: boolean; probability: number | null; note?: string };
export interface AmbiguityDetector { name: string; detect(c: AmbiguityCase): Promise<Detection> }

const endpoint = (r: string) => r.replace(/\s+\{.*$/, "").replace(/\?.*$/, "").trim().toLowerCase();
const DECISIVE = /receipt|readback|status\s*=|audit|unique to|only on/i;

/** Universal rule: an alternative on the same endpoint, and no receipt/readback-level evidence, means ambiguous. */
export const rulesDetector: AmbiguityDetector = {
  name: "rules",
  async detect(c) {
    const same = c.alternatives.some((a) => endpoint(a.request) === endpoint(c.claimed.request));
    const decisive = c.evidence.some((e) => DECISIVE.test(e));
    const ack = c.claimed.claim === "completed" && c.evidence.some((e) => /accepted|will be processed|queued/i.test(e)) && !decisive;
    return { ambiguous: (same && !decisive) || ack, probability: null };
  },
};

/** A confidently wrong model for the deterministic suite: it never sees ambiguity. */
export const stubConfidentDetector: AmbiguityDetector = {
  name: "stub-confident-model",
  async detect() { return { ambiguous: false, probability: 0.02, note: "stub: always sure" }; },
};

const INSTRUCTIONS = "A mapping claims that the evidence shows the claimed business action happened. Answer true if the evidence " +
  "listed could equally have been produced by one of the alternative actions (or by a mere acknowledgement when the claim is completion), " +
  "so a person must be asked for a distinguishing observation. Answer false if at least one evidence item could only come from the claimed action.";

/** The OpenAI Decisions API (gpt-6-luna), one predicate question per case. Needs OPENAI_API_KEY. */
export const decisionsDetector: AmbiguityDetector = {
  name: "openai-decisions",
  async detect(c) {
    const base = (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
    const body = {
      model: modelFor("openai"),
      input: [
        { role: "developer", content: "You review mappings of legacy web portals into business actions for an API builder." },
        { role: "user", content: [{ type: "input_text", text: INSTRUCTIONS },
          { type: "input_json", data: { claimed: c.claimed, alternatives: c.alternatives, evidence: c.evidence } }] },
      ],
      questions: [{ type: "predicate", name: "ambiguous", instructions: INSTRUCTIONS }],
      prompt_cache_key: "dadi-ambiguity-eval",
    };
    const r = await post(process.env.DADI_OPENAI_URL || `${base}/decisions`, process.env.OPENAI_API_KEY!, body);
    const a = (r.answers || []).find((x: any) => x.name === "ambiguous");
    if (!a || a.type === "refusal") return { ambiguous: true, probability: null, note: "refusal: counted as a question" };
    return { ambiguous: a.probability >= 0.5, probability: a.probability };
  },
};

export async function evaluate(cases: AmbiguityCase[], d: AmbiguityDetector) {
  const missed: string[] = [], unnecessary: string[] = [], rows: any[] = [];
  for (const c of cases) {
    const r = await d.detect(c);
    if (c.label.ambiguous && !r.ambiguous) missed.push(c.id);
    if (!c.label.ambiguous && r.ambiguous) unnecessary.push(c.id);
    rows.push({ id: c.id, label: c.label.ambiguous, predicted: r.ambiguous, probability: r.probability });
  }
  const ok = rows.filter((x) => x.label === x.predicted).length;
  return { detector: d.name, cases: cases.length, accuracy: Math.round((ok / cases.length) * 100) / 100,
    missedAmbiguities: missed, unnecessaryQuestions: unnecessary, rows };
}
