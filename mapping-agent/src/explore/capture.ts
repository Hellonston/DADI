// DADI capture: records a HAR + the person's action log (clicks, submits, inputs) while a person (or a flow script)
// uses the site. Mark business intents from the browser console: __dadiMark("create order").
// repeat=2 runs the flow twice with different inputs (the flow receives {run}); the mapper compares both passes to
// tell parameters from constants. The DADI_PASS password is removed from the HAR and the action log at the end.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Page } from "playwright";
import { INIT } from "./instrument.js";
import { scrubRun } from "./scrub.js";

export type Flow = (page: Page, intent: (text: string) => void, ctx: { run: number; repeat: number }) => Promise<void>;
export type CaptureOptions = { url: string; outDir: string; headless?: boolean; flow?: Flow | string; repeat?: number; log?: (m: string) => void };

export async function capture(o: CaptureOptions) {
  const say = o.log || ((m: string) => console.log(m));
  mkdirSync(o.outDir, { recursive: true });
  const actionsFile = join(o.outDir, "actions.jsonl");
  writeFileSync(actionsFile, "");
  const log = (a: unknown) => appendFileSync(actionsFile, JSON.stringify(a) + "\n");
  let flow = o.flow;
  if (typeof flow === "string") {
    const m = await import(pathToFileURL(resolve(flow)).href);
    flow = (m.default || m) as Flow;
  }
  const repeat = o.repeat ?? 1;
  const browser = await chromium.launch({ headless: !!o.headless });
  try {
    const context = await browser.newContext({ recordHar: { path: join(o.outDir, "network.har"), content: "embed" } });
    await context.exposeBinding("__dadiLog", (_src, a) => log(a));
    await context.addInitScript(INIT);
    context.on("page", (p) => p.on("framenavigated", (f) => { if (f === p.mainFrame()) log({ kind: "navigate", t: Date.now(), page: f.url() }); }));
    const page = await context.newPage();
    log({ kind: "start", t: Date.now(), page: o.url });
    await page.goto(o.url);
    if (flow) {
      for (let run = 0; run < repeat; run++) {
        if (run) await page.goto(o.url);
        await (flow as Flow)(page, (intent) => log({ kind: "intent", t: Date.now(), intent }), { run, repeat });
      }
    } else {
      say("Do the work in the browser. Close the window to finish.");
      await new Promise((r) => page.on("close", r));
    }
    await context.close();
  } finally {
    await browser.close();
  }
  const n = scrubRun(o.outDir);
  say(`done: ${o.outDir}${n ? ` (${n} occurrences of the credentials replaced in the HAR and action log)` : ""}`);
  return { outDir: o.outDir, scrubbed: n };
}
