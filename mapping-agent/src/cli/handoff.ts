#!/usr/bin/env -S npx tsx
// The builder-facing handoff CLI. Every write goes through MappingStore.submit (the gate); nothing here can set a status.
//   npm run handoff -- list <portal>
//   npm run handoff -- get <portal> <actionId> [revision]          the exact revision (default: latest), with its assessment
//   npm run handoff -- questions <portal>                           open gaps (questions the mapping side raises)
//   npm run handoff -- ask <ask.json|->                             ask_mapping: one missing/disputed fact -> reply
//   npm run handoff -- answer <portal> <gapId> --evidence ev.json [--acceptance-case ac.json] [--env env.json]
//                                                                   evidence -> new revision (+ verify); an action published
//                                                                   from a run has no acceptance case yet: send one with it
//   npm run handoff -- close <portal> <gapId> --check-ref <id>      the builder's own check passed
//   npm run handoff -- submit <proposal.json> [--via direct|agent]  a new revision (a caller assessment is ignored)
//   npm run handoff -- import <handoff.json>                        re-checked; its assessment is ignored
//   npm run handoff -- publish <run_dir> [--portal ref]             every action of a mapping run, through the gate
//   npm run handoff -- verify <portal> <actionId> <revision> --env env.json
//   npm run handoff -- record <portal> <verificationId>             a verification record
//   npm run handoff -- queue <portal>                               infra faults routed to the test owner
// Options: --store <dir> (default $DADI_STORE or ./store), --registry <file> (default the shared action registry).
// env.json names a test environment; its credentials are read from environment variables, never from the file:
//   { "id": "...", "baseUrl": "https://test-portal", "fixture": {"id": "...", "version": "sha256:..."}, "authorizedForWrites": true,
//     "adminKeyEnv": "DADI_FIXTURE_ADMIN_KEY", "accounts": { "clerk": { "userEnv": "DADI_TEST_USER", "passwordEnv": "DADI_TEST_PASSWORD" } } }
import { readFileSync } from "node:fs";
import { loadEnv } from "../core/envfile.js";
import { HttpTestEnvironment } from "../handoff/env.js";
import { publishRun } from "../handoff/from-run.js";
import { MappingStore } from "../handoff/store.js";
import { parseArgs, str } from "./args.js";

loadEnv();
const { opts, pos } = parseArgs(process.argv.slice(2));
const [cmd, ...rest] = pos;
const store = new MappingStore(str(opts.store) || process.env.DADI_STORE || undefined, str(opts.registry));
const out = (v: unknown) => console.log(JSON.stringify(v, null, 2));
const readIn = (p: string) => JSON.parse(p === "-" ? readFileSync(0, "utf8") : readFileSync(p, "utf8"));

export function envFromFile(path: string) {
  const c = readIn(path);
  const need = (name: string) => {
    const v = process.env[name];
    if (!v) throw new Error(`environment variable ${name} (named in ${path}) is not set`);
    return v;
  };
  const accounts = Object.fromEntries(Object.entries<any>(c.accounts || {}).map(([label, a]) => [label, { user: need(a.userEnv), password: need(a.passwordEnv) }]));
  return new HttpTestEnvironment({ id: c.id, baseUrl: c.baseUrl, fixture: c.fixture, adminKey: need(c.adminKeyEnv), accounts,
    authorizedForWrites: c.authorizedForWrites === true, timeoutMs: c.timeoutMs });
}

async function main() {
  switch (cmd) {
    case "list": {
      const [portal] = rest;
      return out(Object.entries(store.actions(portal)).map(([actionId, e]) => {
        const h = store.getMapping(portal, actionId, e.latest);
        return { actionId, businessAction: e.businessAction, latestRevision: e.latest, status: h.assessment.status, gaps: h.assessment.gaps.length };
      }));
    }
    case "get": {
      const [portal, actionId, r] = rest;
      return out(store.getMapping(portal, actionId, r ? Number(r) : store.actions(portal)[actionId]?.latest ?? 0));
    }
    case "questions": return out(store.questions(rest[0]));
    case "ask": return out(store.askMapping(readIn(rest[0])));
    case "answer": {
      const [portal, gapId] = rest;
      const ev = opts.evidence ? readIn(String(opts.evidence)) : null;
      const ac = opts.acceptanceCase ? readIn(String(opts.acceptanceCase)) : undefined;
      const r = await store.answerGap(portal, gapId, ev ? { evidence: Array.isArray(ev) ? ev : [ev], acceptanceCase: ac } : { assertion: str(opts.assertion) || "" },
        opts.env ? envFromFile(String(opts.env)) : null);
      return out(r);
    }
    case "close": return out({ status: store.closeGap(rest[0], rest[1], { passed: true, ref: String(opts.checkRef || "") }) });
    case "submit": return out(store.submit(readIn(rest[0]), (str(opts.via) as any) || "direct"));
    case "import": return out(store.importHandoff(readIn(rest[0])));
    case "publish": {
      const r = publishRun(store, rest[0], { portalRef: str(opts.portal) });
      return out({ portalRef: r.portalRef, actions: r.actions.map((a) => ({ ...a,
        assessment: a.result.status === "accepted" ? (({ status, reasons, gaps }) => ({ status, reasons: reasons.map((x) => x.code), questions: gaps.map((g) => g.question) }))(
          store.getMapping(r.portalRef, a.result.actionId, a.result.revision).assessment) : null })) });
    }
    case "verify": {
      const [portal, actionId, r] = rest;
      if (!opts.env) throw new Error("verify needs --env env.json (an authorized test environment)");
      const rec = await store.verify(portal, actionId, Number(r), envFromFile(String(opts.env)));
      return out({ record: rec, assessment: store.getMapping(portal, actionId, Number(r)).assessment });
    }
    case "record": return out(store.verification(rest[0], rest[1]));
    case "queue": return out(store.testOwnerQueue(rest[0]));
    default:
      console.error("usage: handoff list|get|questions|ask|answer|close|submit|import|publish|verify|record|queue (see the header of src/cli/handoff.ts)");
      process.exitCode = 2;
  }
}
main().catch((e) => { console.error(String(e?.message || e)); process.exitCode = 1; });
