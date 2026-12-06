// Versioned mapping store: immutable revisions per (portal, action), content-addressed evidence and request templates,
// verification records bound to exact content, the test-owner queue and the ask_mapping gaps. Plain JSON files under
// DADI_STORE (default mapping-agent/store/), next to the run folders; action ids come from the same registry as the mapper.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../core/envfile.js";
import * as R from "../core/registry.js";
import { canonical, sha256, shortId } from "./hash.js";
import { boundTo, decisiveSuggestion, describe, grounds, staticCheck, verifyRevision, writeReasons, type StoreView, type StoredRevision, type VerifyContext } from "./gate.js";
import { validate } from "./schemas.js";
import type { TestEnvironment } from "./env.js";
import {
  CHECK_VERSION, HANDOFF_SCHEMA, REPLY_SCHEMA, type AcceptanceCase, type AskMapping, type AskMappingReply, type Assessment, type Assertion,
  type Evidence, type MappingHandoff, type Proposal, type Reason, type Ref, type RequestTemplate, type SubmittedVia, type VerificationRecord,
} from "./types.js";

export class NotFound extends Error {}
export type SubmitResult =
  | { status: "accepted"; portalRef: string; actionId: string; revision: number; created: boolean; notes: string[] }
  | { status: "rejected"; errors: Reason[] };

const PORTAL_RE = /^[a-z0-9][a-z0-9._-]{0,80}$/;
/** The portalRef of a mapped site ("127.0.0.1:8770" -> "127.0.0.1-8770"): the registry keeps the site as mapped. */
export const portalKey = R.siteKey;
const ACTION_RE = /^act_[0-9]+$/;
const SECRET_NAME = /pass|clave|contrase|pwd|secret|token|\bpin\b|session|cookie|authorization|api[-_]?key/i;
const PH = /^\{\{\s*[A-Za-z0-9_.-]+\s*\}\}$/;

export class MappingStore implements StoreView {
  constructor(public dir: string = process.env.DADI_STORE || join(ROOT, "store"), public registryPath: string | undefined = undefined, private ctx: VerifyContext = {}) {
    mkdirSync(dir, { recursive: true });
  }

  // ---------------------------------------------------------------- files
  private p(portal: string, ...parts: string[]) {
    if (!PORTAL_RE.test(portal)) throw new NotFound(`invalid portalRef ${portal}`);
    return join(this.dir, portal, ...parts);
  }
  private read<T>(path: string): T | null {
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : null;
  }
  private write(path: string, v: unknown, once = false) {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify(v, null, 2) + "\n", once ? { flag: "wx" } : undefined);
  }
  private now() { return (this.ctx.now || (() => new Date().toISOString()))(); }

  // ---------------------------------------------------------------- record signatures: only this store's verify writes valid ones
  private key(): Buffer {
    const p = join(this.dir, ".store-key");
    if (!existsSync(p)) {
      try { writeFileSync(p, randomBytes(32).toString("hex") + "\n", { mode: 0o600, flag: "wx" }); } catch { /* created concurrently */ }
    }
    return Buffer.from(readFileSync(p, "utf8").trim(), "hex");
  }
  private mac(rec: VerificationRecord) { return createHmac("sha256", this.key()).update(canonical(rec)).digest("hex"); }
  private signed(portal: string, rec: VerificationRecord): boolean {
    const p = this.p(portal, "verifications", `${rec.id}.mac`);
    if (!/^ver_[0-9a-f]+$/.test(rec.id) || !existsSync(p)) return false;
    const a = Buffer.from(readFileSync(p, "utf8").trim(), "hex"), b = Buffer.from(this.mac(rec), "hex");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  // ---------------------------------------------------------------- evidence and templates (content-addressed, redacted)
  putEvidence(e: Evidence): Ref {
    const v = validate("evidence.v1", e);
    if (!v.valid) throw new Error(`evidence does not match evidence.v1: ${v.errors.join("; ")}`);
    if (/(password|passwd|contrase(ñ|n)a|set-cookie|authorization:)\s*[=:]\s*\S{3,}/i.test(canonical(e.facts))) throw new Error("evidence carries a credential: redact it first");
    const ref = { id: shortId("ev_", e), version: sha256(e) };
    const path = this.p(e.portalRef, "evidence", `${ref.id}.json`);
    if (!existsSync(path)) this.write(path, e);
    return ref;
  }
  putTemplate(t: RequestTemplate): Ref {
    const v = validate("request-template.v1", t);
    if (!v.valid) throw new Error(`template does not match request-template.v1: ${v.errors.join("; ")}`);
    for (const [k, val] of [...Object.entries(t.headers), ...Object.entries(t.body)]) {
      if (SECRET_NAME.test(k) && val && !PH.test(val) && !/^<(secret|user|opaque)/.test(val)) throw new Error(`template field ${k} carries a literal secret: use a placeholder bound to the authenticated context`);
    }
    if (Object.keys(t.headers).some((k) => /^(cookie|authorization)$/i.test(k))) throw new Error("templates never carry cookie or authorization headers");
    const ref = { id: shortId("tpl_", t), version: sha256(t) };
    const path = this.p(t.portalRef, "templates", `${ref.id}.json`);
    if (!existsSync(path)) this.write(path, t);
    return ref;
  }
  evidence(portal: string, ref: Ref): Evidence | null {
    const e = this.read<Evidence>(this.p(portal, "evidence", `${ref.id}.json`));
    return e && sha256(e) === ref.version && e.portalRef === portal ? e : null;
  }
  template(portal: string, ref: Ref): RequestTemplate | null {
    const t = this.read<RequestTemplate>(this.p(portal, "templates", `${ref.id}.json`));
    return t && sha256(t) === ref.version && t.portalRef === portal ? t : null;
  }

  // ---------------------------------------------------------------- fixtures (the current version a record must match)
  registerFixture(portal: string, id: string, version: string) {
    const path = this.p(portal, "fixtures.json");
    const cur = this.read<Record<string, string>>(path) || {};
    cur[id] = version;
    this.write(path, cur);
  }
  currentFixture(portal: string, id: string): string | null {
    return (this.read<Record<string, string>>(this.p(portal, "fixtures.json")) || {})[id] ?? null;
  }

  // ---------------------------------------------------------------- revisions
  private index(portal: string) {
    return this.read<Record<string, { businessAction: string; verb: string; latest: number }>>(this.p(portal, "actions.json")) || {};
  }
  actions(portal: string) {
    return this.index(portal);
  }
  revisions(portal: string, actionId: string): number[] {
    const d = this.p(portal, actionId);
    return existsSync(d) ? readdirSync(d).map((f) => /^r(\d+)\.json$/.exec(f)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b) : [];
  }
  revision(portal: string, actionId: string, revision: number): StoredRevision | null {
    if (!ACTION_RE.test(actionId) || !Number.isInteger(revision)) return null;
    return this.read<StoredRevision>(this.p(portal, actionId, `r${revision}.json`));
  }
  otherActions(portal: string, actionId: string): StoredRevision[] {
    return Object.entries(this.index(portal)).filter(([a]) => a !== actionId).map(([a, e]) => this.revision(portal, a, e.latest)).filter(Boolean) as StoredRevision[];
  }

  /** The site a portalRef was mapped under (the registry keeps sites as mapped, e.g. "127.0.0.1:8770"); else the portalRef. */
  private siteFor(reg: R.Registry, P: string): string {
    return (Object.values(reg.actions).find((e: any) => portalKey(e.site) === P) as any)?.site ?? P;
  }

  /** The one entry point for new content: direct submissions, imports, edits, agent output and clarifications all land here.
   *  A caller-supplied assessment is ignored: the stored revision starts unverified and only the gate can decide. */
  submit(p: Proposal, via: SubmittedVia, hint: { signature?: string | null } = {}): SubmitResult {
    const errors: Reason[] = [];
    const notes: string[] = [];
    if (!PORTAL_RE.test(p?.portalRef || "")) return { status: "rejected", errors: [{ code: "portal_invalid", detail: `invalid portalRef ${p?.portalRef}` }] };
    const P = p.portalRef;
    if (p.assessment !== undefined) notes.push("caller_assessment_ignored: only the completion gate sets the assessment");
    if (p.proposedBy?.confidence != null) notes.push("model_confidence_ignored: confidence never marks a revision complete");
    const ac = p.evidence?.acceptanceCase || null;
    // references must resolve inside this portal (and inside the target's tenant)
    const tenant = ac?.actorAndTarget.target.tenant ?? null;
    for (const r of [...(p.evidence?.refs || []), ...(ac?.observationSource.evidence || [])]) {
      const e = this.evidence(P, r);
      if (!e) errors.push({ code: "evidence_not_found", detail: `evidence ${r.id}@${r.version.slice(7, 19)} does not exist in ${P}`, refs: [r] });
      else if (tenant && e.tenant && e.tenant !== tenant) errors.push({ code: "evidence_out_of_scope", detail: `evidence ${r.id} belongs to another tenant than the target`, refs: [r] });
    }
    const tplRefs = [...(p.binding?.steps || []).map((s) => s.template), ...(ac?.contrastCase?.binding.steps.map((s) => s.template) || []),
      ...((p.outcome?.lookAlikes || []).map((l) => l.template).filter(Boolean) as Ref[])];
    for (const r of tplRefs) if (!this.template(P, r)) errors.push({ code: "template_not_found", detail: `template ${r.id} does not exist in ${P}`, refs: [r] });
    for (const v of p.binding?.variables || []) {
      if (v.source.kind === "constant" && SECRET_NAME.test(v.name) && v.source.value && !/^<(secret|user|opaque)/.test(v.source.value)) {
        errors.push({ code: "secret_in_handoff", detail: `${v.name} is a credential: bind it to the authenticated context, never as a constant` });
      }
    }
    if (errors.length) return { status: "rejected", errors };

    // the action id: kept when the implementation or evidence changes, new when the business action changes
    const idx = this.index(P);
    const nm = R.normName(p.meaning.businessAction);
    let actionId = p.actionId || null;
    if (actionId) {
      const known = idx[actionId];
      const reg = R.load(this.registryPath).actions[actionId];
      const regHere = !!reg && portalKey(reg.site) === P && R.verbMatches(reg.verb, p.meaning.verb);
      // the mapping pipeline follows the registry: it kept the id across runs because the request signature matched (the
      // label may have changed, e.g. "Guardar" -> "Save"), so the stored business action takes the run's new name
      const renamedByRegistry = via === "pipeline" && regHere && (!!hint.signature && reg.signatures.includes(hint.signature) || reg.names.includes(nm));
      const same = (known ? R.normName(known.businessAction) === nm && R.verbMatches(known.verb, p.meaning.verb)
        : regHere && (reg.names.includes(nm) || R.normName(reg.name) === nm)) || renamedByRegistry;
      if (same && known && R.normName(known.businessAction) !== nm) notes.push(`business_action_renamed: "${known.businessAction}" -> "${p.meaning.businessAction}" (the registry kept ${actionId})`);
      if (!same) {
        return { status: "rejected", errors: [{ code: known || reg ? "business_action_changed" : "action_unknown",
          detail: known || reg ? `${actionId} is "${known?.businessAction ?? reg.name}" (${known?.verb ?? reg.verb}); a different business action needs a new id`
            : `${actionId} is not an action of ${P}` }] };
      }
    } else {
      actionId = Object.entries(idx).find(([, e]) => R.normName(e.businessAction) === nm && e.verb === p.meaning.verb)?.[0] || null;
      if (!actionId) {
        const reg = R.load(this.registryPath);
        actionId = R.assign(reg, this.siteFor(reg, P), [{ name: p.meaning.businessAction, verb: p.meaning.verb, named: true, signature: `handoff:${nm}`,
          fingerprint: sha256(p.binding).slice(7, 23) }])[0].action_id;
        R.save(reg);
      }
    }

    const content = { meaning: p.meaning, binding: p.binding, authority: p.authority, outcome: p.outcome, evidence: { refs: p.evidence.refs, acceptanceCase: ac } };
    const contentHash = sha256(content);
    const latest = idx[actionId]?.latest ?? 0;
    const prev = latest ? this.revision(P, actionId, latest) : null;
    if (prev && prev.identity.contentHash === contentHash) return { status: "accepted", portalRef: P, actionId, revision: latest, created: false, notes };
    const rev: StoredRevision = {
      schema: HANDOFF_SCHEMA,
      identity: { portalRef: P, actionId, revision: latest + 1, previousRevision: latest || null, contentHash, createdAt: this.now(), submittedVia: via },
      ...content,
      proposedBy: { kind: p.proposedBy?.kind || via, model: p.proposedBy?.model ?? null, confidence: p.proposedBy?.confidence ?? null, note: p.proposedBy?.note ?? null },
    };
    const check = validate("mapping-handoff.v1", { ...rev, assessment: { status: "unverified", reasons: [], gaps: [], verificationRecord: null, readyForBuilderTest: false } });
    if (!check.valid) return { status: "rejected", errors: check.errors.map((e) => ({ code: "schema_invalid", detail: e })) };
    this.write(this.p(P, actionId, `r${latest + 1}.json`), rev, true); // immutable: never overwritten
    idx[actionId] = { businessAction: p.meaning.businessAction, verb: p.meaning.verb, latest: latest + 1 };
    this.write(this.p(P, "actions.json"), idx);
    return { status: "accepted", portalRef: P, actionId, revision: latest + 1, created: true, notes };
  }

  /** Import an exported handoff: its assessment and any verification it carries are ignored and checked again. */
  importHandoff(h: any): SubmitResult {
    const r = this.submit({ portalRef: h?.identity?.portalRef, actionId: h?.identity?.actionId, meaning: h?.meaning, binding: h?.binding, authority: h?.authority,
      outcome: h?.outcome, evidence: h?.evidence, proposedBy: { kind: "import", note: `imported revision ${h?.identity?.revision ?? "?"}` }, assessment: h?.assessment }, "import");
    if (r.status === "accepted" && h?.assessment) r.notes.push("imported_assessment_ignored: verification records are never imported");
    return r;
  }

  /** Edit = a new revision of the same action from an existing one (the id stays; the business action must not change). */
  edit(portal: string, actionId: string, fromRevision: number, change: (p: Proposal) => Proposal, via: SubmittedVia = "edit"): SubmitResult {
    const base = this.revision(portal, actionId, fromRevision);
    if (!base) throw new NotFound(`${portal}/${actionId}@${fromRevision} not found`);
    const { identity, proposedBy, schema, ...rest } = base;
    return this.submit(change(JSON.parse(JSON.stringify({ portalRef: portal, actionId, ...rest }))), via);
  }

  // ---------------------------------------------------------------- verification and assessment
  verifications(portal: string, actionId: string, revision: number): VerificationRecord[] {
    const d = this.p(portal, "verifications");
    if (!existsSync(d)) return [];
    return readdirSync(d).filter((f) => f.endsWith(".json")).map((f) => this.read<VerificationRecord>(join(d, f))!)
      .filter((v) => v && v.actionId === actionId && v.revision === revision).sort((a, b) => (a.finishedAt < b.finishedAt ? 1 : a.finishedAt > b.finishedAt ? -1 : 0));
  }
  verification(portal: string, id: string): VerificationRecord | null {
    return /^ver_[0-9a-f]+$/.test(id) ? this.read<VerificationRecord>(this.p(portal, "verifications", `${id}.json`)) : null;
  }

  async verify(portal: string, actionId: string, revision: number, env: TestEnvironment | null): Promise<VerificationRecord> {
    const rev = this.revision(portal, actionId, revision);
    if (!rev) throw new NotFound(`${portal}/${actionId}@${revision} not found`);
    const rec = await verifyRevision(this, rev, env, this.ctx);
    this.write(this.p(portal, "verifications", `${rec.id}.json`), rec);
    writeFileSync(this.p(portal, "verifications", `${rec.id}.mac`), this.mac(rec) + "\n");
    // the environment that ran the case reports the portal fixture it runs now: records made on another version are stale
    const fx = rev.evidence.acceptanceCase?.initialState.fixture;
    if (env && fx && env.fixture.id === fx.id && this.currentFixture(portal, fx.id) !== env.fixture.version) this.registerFixture(portal, fx.id, env.fixture.version);
    if (rec.status === "verification_incomplete") {
      appendFileSync(this.p(portal, "test-owner-queue.jsonl"), JSON.stringify({ at: rec.finishedAt, portalRef: portal, actionId, revision,
        verificationRecord: rec.id, fault: rec.infraFault, environment: rec.environment?.id ?? null }) + "\n");
    }
    return rec;
  }

  testOwnerQueue(portal: string): any[] {
    const p = this.p(portal, "test-owner-queue.jsonl");
    return existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  }

  /** A record counts only if this store's verify wrote it (schema, id = hash of its content, store signature), it is bound to
   *  this exact content and to the fixture the portal runs now, and, for "complete", the case really ran: candidate and every
   *  look-alike executed, every look-alike failed, in an environment authorized for whatever the check sends. */
  private fresh(rev: StoredRevision, rec: VerificationRecord): boolean {
    const P = rev.identity.portalRef;
    if (!validate("verification-record.v1", rec).valid) return false;
    const { id, ...rest } = rec;
    if (id !== shortId("ver_", rest) || !this.signed(P, rec)) return false;
    if (rec.portalRef !== P || rec.actionId !== rev.identity.actionId || rec.revision !== rev.identity.revision) return false;
    if (rec.status !== "decided" || rec.boundTo.checkVersion !== CHECK_VERSION) return false;
    const st = staticCheck(this, rev);
    if (canonical(rec.boundTo) !== canonical(boundTo(this, rev, st.contrasts))) return false;
    const fx = rec.boundTo.fixture;
    if (fx && this.currentFixture(P, fx.id) !== fx.version) return false; // no known current version: nothing says the portal is unchanged
    if (rec.decision === "complete") {
      const env = rec.environment;
      if (!env || !rec.candidate.executed || rec.reasons.length || rec.contrast.some((c) => !c.executed || c.passedSameCheck !== false)) return false;
      if (fx && env.fixtureVersion !== fx.version) return false;
      if (writeReasons(this, rev, st.contrasts).length && !env.authorizedForWrites) return false;
    }
    return true;
  }

  assessment(rev: StoredRevision): Assessment {
    const recs = this.verifications(rev.identity.portalRef, rev.identity.actionId, rev.identity.revision);
    const good = recs.find((r) => this.fresh(rev, r));
    if (good) {
      return { status: good.decision!, reasons: good.reasons, gaps: good.gaps, verificationRecord: good.id, readyForBuilderTest: good.decision === "complete" };
    }
    const st = staticCheck(this, rev);
    if (st.reasons.length) return { status: "partial", reasons: st.reasons, gaps: st.gaps, verificationRecord: null, readyForBuilderTest: false };
    const last = recs[0];
    const reasons: Reason[] = last?.status === "verification_incomplete"
      ? [{ code: "verification_incomplete", detail: `the last check did not finish (${last.infraFault?.kind}); routed to the test owner` }]
      : recs.length ? [{ code: "verification_stale", detail: "the passing record was made for other content, evidence, fixture or check version" }]
        : [{ code: "not_verified", detail: "no verification record for this exact revision yet" }];
    return { status: "unverified", reasons, gaps: [], verificationRecord: last?.id ?? null, readyForBuilderTest: false };
  }

  /** getMapping(portalRef, actionId, revision): the exact revision asked for, with its current assessment. */
  getMapping(portalRef: string, actionId: string, revision: number): MappingHandoff {
    const rev = this.revision(portalRef, actionId, revision);
    if (!rev) throw new NotFound(`${portalRef}/${actionId}@${revision} not found`);
    const h: MappingHandoff = { ...rev, assessment: this.assessment(rev) };
    const v = validate("mapping-handoff.v1", h);
    if (!v.valid) throw new Error(`producer bug: handoff does not match mapping-handoff.v1: ${v.errors.join("; ")}`);
    return h;
  }

  /** Questions the mapping side currently raises (open gaps of partial revisions). Infra faults raise none. */
  questions(portal: string) {
    return Object.entries(this.index(portal)).flatMap(([a, e]) => this.getMapping(portal, a, e.latest).assessment.gaps.map((g) => ({ actionId: a, revision: e.latest, ...g })));
  }

  async submitForCompletion(p: Proposal, env: TestEnvironment | null, via: SubmittedVia) {
    const r = this.submit(p, via);
    if (r.status !== "accepted") return { result: r, handoff: null, record: null };
    const record = await this.verify(r.portalRef, r.actionId, r.revision, env);
    return { result: r, handoff: this.getMapping(r.portalRef, r.actionId, r.revision), record };
  }

  // ---------------------------------------------------------------- ask_mapping
  private gapPath(portal: string, gapId: string) {
    if (!/^[A-Za-z0-9_.:-]{1,120}$/.test(gapId)) throw new Error("invalid gapId");
    return this.p(portal, "gaps", `${shortId("g", gapId)}.json`);
  }
  private findGap(req: AskMapping) {
    const key = sha256({ p: req.portalRef, a: req.actionId, r: req.sourceRevision, k: req.kind, q: req.question.trim().toLowerCase(), n: req.neededToClose });
    const own = this.loadGap(req.portalRef, req.gapId); // an id seen before (an alias stub leads to the gap it names)
    if (own) return own;
    const d = this.p(req.portalRef, "gaps");
    const same = existsSync(d) ? readdirSync(d).map((f) => this.read<any>(join(d, f))).find((g) => g?.key === key) : null;
    if (same) { // the same question under another id: the same gap
      same.aliases = [...new Set([...(same.aliases || []), req.gapId])];
      this.write(this.gapPath(req.portalRef, same.gapId), same);
      this.write(this.gapPath(req.portalRef, req.gapId), { alias: same.gapId });
      return same;
    }
    const g = { gapId: req.gapId, key, request: req, aliases: [], deliveries: 0, answers: [] as any[], status: "open", builderCheck: null, createdAt: this.now() };
    this.write(this.gapPath(req.portalRef, req.gapId), g);
    return g;
  }
  private loadGap(portal: string, gapId: string) {
    const g = this.read<any>(this.gapPath(portal, gapId));
    return g?.alias ? this.read<any>(this.gapPath(portal, g.alias)) : g;
  }

  private groundedFacts(rev: StoredRevision, a: Assertion) {
    const ac = rev.evidence.acceptanceCase;
    if (!ac) return [];
    const out: { ref: Ref; fact: any }[] = [];
    for (const r of ac.observationSource.evidence) {
      const e = this.evidence(rev.identity.portalRef, r);
      for (const f of e?.facts || []) if (grounds(a, f, ac.input)) out.push({ ref: r, fact: f });
    }
    return out;
  }

  private disposition(g: any): AskMappingReply {
    const q: AskMapping = g.request;
    const base = { schema: REPLY_SCHEMA, gapId: q.gapId, portalRef: q.portalRef, actionId: q.actionId, sourceRevision: q.sourceRevision } as const;
    const src = this.revision(q.portalRef, q.actionId, q.sourceRevision)!;
    const need = q.neededToClose.assertion;
    const status = g.status === "closed" ? "closed" : "open";
    // resolved: a later revision carries decisive evidence for what was needed and does not fail the gate
    if (need) {
      for (const n of this.revisions(q.portalRef, q.actionId).filter((r) => r > q.sourceRevision).reverse()) {
        const rev = this.revision(q.portalRef, q.actionId, n)!;
        const facts = this.groundedFacts(rev, need);
        const a = this.assessment(rev);
        if (!facts.length || a.status === "contradicted" || a.status === "partial") continue;
        const changed = ["meaning", "binding", "authority", "outcome", "evidence.refs", "evidence.acceptanceCase"].filter((k) => {
          const get = (o: any) => k.split(".").reduce((x, y) => x?.[y], o);
          return canonical(get(rev)) !== canonical(get(src));
        });
        const ac = rev.evidence.acceptanceCase!;
        return { ...base, disposition: "resolved", gapStatus: status === "closed" ? "closed" : "awaiting_builder_retest",
          resolved: { decisiveEvidence: [...new Set(facts.map((f) => f.ref.id))].map((id) => facts.find((f) => f.ref.id === id)!.ref), changedFields: changed, newRevision: n,
            checkToRerun: { acceptanceCaseId: ac.id, acceptanceCaseVersion: sha256(ac), verificationRecord: a.verificationRecord } },
          mappingConfirmed: null, unresolved: null };
      }
      // mapping_confirmed: the source revision already has the evidence
      const facts = this.groundedFacts(src, need);
      if (facts.length) {
        const ac = src.evidence.acceptanceCase!;
        return { ...base, disposition: "mapping_confirmed", gapStatus: status === "closed" ? "closed" : "open",
          mappingConfirmed: { evidence: facts.map((f) => f.ref).filter((r, i, all) => all.findIndex((x) => x.id === r.id) === i), facts: facts.map((f) => f.fact),
            reproduce: `Reset ${ac.initialState.fixture.id}@${ac.initialState.fixture.version.slice(7, 19)} to seed "${ac.initialState.seed}", log in as ${ac.actorAndTarget.actor.account} ` +
              `(${ac.actorAndTarget.actor.role}, tenant ${ac.actorAndTarget.actor.tenant}), run the ${src.binding.steps.length} step(s) of revision ${src.identity.revision} with input ` +
              `${JSON.stringify(ac.input)}, then read back tenant ${ac.actorAndTarget.target.tenant}: expect ${describe(need, ac.input)}.` },
          resolved: null, unresolved: null };
      }
    }
    const ac = src.evidence.acceptanceCase;
    const target = ac ? ac.input[ac.actorAndTarget.target.recordInput] : `{${src.outcome.targetRecord.keyInput}}`;
    const sug = need || decisiveSuggestion(src);
    const alt = src.outcome.lookAlikes.map((l) => `"${l.name}"`).join(", ");
    return { ...base, disposition: "unresolved", gapStatus: status === "closed" ? "closed" : "open", resolved: null, mappingConfirmed: null,
      unresolved: { unknown: q.neededToClose.description || q.question,
        smallestObservation: `From the initial state${ac ? ` "${ac.initialState.seed}"` : ""}, run "${src.meaning.businessAction}" once for ${target} and read back ` +
          `${sug ? describe(sug, ac?.input || {}) : "the target record"}${alt ? `; run ${alt} from the same state and show it does not produce it` : ""}.` } };
  }

  /** ask_mapping: the builder asks about one missing or disputed portal fact. Idempotent per gap. */
  askMapping(req: AskMapping): AskMappingReply {
    const full = { schema: "dadi.ask-mapping/1", ...req } as AskMapping;
    const v = validate("ask-mapping.v1", full);
    if (!v.valid) throw new Error(`ask_mapping does not match ask-mapping.v1: ${v.errors.join("; ")}`);
    if (!this.revision(req.portalRef, req.actionId, req.sourceRevision)) throw new NotFound(`${req.portalRef}/${req.actionId}@${req.sourceRevision} not found`);
    const g = this.findGap(full);
    g.deliveries += 1;
    this.write(this.gapPath(req.portalRef, g.gapId), g);
    const reply = { ...this.disposition(g), gapId: req.gapId };
    const rv = validate("ask-mapping-reply.v1", reply);
    if (!rv.valid) throw new Error(`producer bug: reply does not match ask-mapping-reply.v1: ${rv.errors.join("; ")}`);
    return reply;
  }

  /** The mapping side answers a gap. A bare assertion is recorded and leaves the gap open; evidence creates a new revision
   *  (through the same gate) and makes the case eligible for retesting. */
  async answerGap(portal: string, gapId: string,
    answer: { assertion?: string; evidence?: Evidence[]; acceptanceCase?: AcceptanceCase | ((ac: AcceptanceCase | null, refs: Ref[]) => AcceptanceCase) },
    env: TestEnvironment | null = null) {
    const g = this.loadGap(portal, gapId);
    if (!g) throw new NotFound(`gap ${gapId} not found`);
    const q: AskMapping = g.request;
    if (!answer.evidence?.length) {
      g.answers.push({ at: this.now(), kind: "assertion_without_evidence", text: String(answer.assertion || "").slice(0, 300) });
      this.write(this.gapPath(portal, g.gapId), g);
      return { revision: null, record: null, reply: { ...this.disposition(g), gapId } };
    }
    const latest = this.actions(portal)[q.actionId]?.latest;
    const cur = latest ? this.revision(portal, q.actionId, latest) : null;
    if (!cur) throw new NotFound(`${portal}/${q.actionId} not found`);
    if (!cur.evidence.acceptanceCase && !answer.acceptanceCase) { // checked before anything is stored
      return { revision: null, record: null, reply: { ...this.disposition(g), gapId }, rejected: [{ code: "acceptance_case_missing",
        detail: `${q.actionId}@${latest} has no acceptance case: send one with the evidence (handoff answer ... --acceptance-case ac.json)` }] };
    }
    const refs = answer.evidence.map((e) => this.putEvidence(e));
    const withNeed = (ac: AcceptanceCase): AcceptanceCase => ({
      ...ac,
      observationSource: { ...ac.observationSource, evidence: [...ac.observationSource.evidence, ...refs.filter((x) => !ac.observationSource.evidence.some((y) => y.id === x.id))] },
      expectedObservation: { assertions: q.neededToClose.assertion && !ac.expectedObservation.assertions.some((a) => canonical(a) === canonical(q.neededToClose.assertion))
        ? [...ac.expectedObservation.assertions, q.neededToClose.assertion] : ac.expectedObservation.assertions },
    });
    const r = this.edit(portal, q.actionId, latest!, (p) => {
      const ac = p.evidence.acceptanceCase;
      p.evidence.refs = [...p.evidence.refs, ...refs.filter((x) => !p.evidence.refs.some((y) => y.id === x.id))];
      const given = answer.acceptanceCase;
      p.evidence.acceptanceCase = typeof given === "function" ? given(ac, refs) : withNeed(given || ac!);
      p.proposedBy = { kind: "person", note: `answer to gap ${g.gapId}` };
      return p;
    }, "clarification");
    if (r.status !== "accepted") return { revision: null, record: null, reply: { ...this.disposition(g), gapId }, rejected: r.errors };
    g.answers.push({ at: this.now(), kind: "evidence", evidence: refs, newRevision: r.revision });
    this.write(this.gapPath(portal, g.gapId), g);
    const record = env ? await this.verify(portal, r.actionId, r.revision, env) : null;
    return { revision: r.revision, record, reply: { ...this.disposition(g), gapId } };
  }

  /** The builder closes its gap only after its own independent check passed. */
  closeGap(portal: string, gapId: string, builderCheck: { passed: boolean; ref: string }) {
    const g = this.loadGap(portal, gapId);
    if (!g) throw new NotFound(`gap ${gapId} not found`);
    if (builderCheck.passed) {
      g.status = "closed";
      g.builderCheck = builderCheck;
      this.write(this.gapPath(portal, g.gapId), g);
    }
    return g.status;
  }
}
