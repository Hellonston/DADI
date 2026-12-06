// dadi-run browser fallback: when the HTTP replay of an operation fails (a token built by JS, an anti-bot,
// a change in the site), the same operation is repeated in Chromium, filling the fields by name and clicking
// the same button or postback control. Generic: runner.ts builds the plan from replay.json.
// Plan: {origin, login?: {page, user, pass, user_field, pass_field}, steps: [{open}|{fill, click, event}|{fetch}]}
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { chromium, type Locator, type Page } from "playwright";
import { Failure, type Res } from "./http.js";

const esc = (s: unknown) => String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
const MIME: Record<string, string> = {
  ".pdf": "application/pdf", ".csv": "text/csv", ".txt": "text/plain", ".xml": "application/xml", ".json": "application/json",
  ".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".zip": "application/zip", ".html": "text/html", ".htm": "text/html",
};

export async function runBrowser(plan: any): Promise<Res> {
  let browser;
  try {
    browser = await chromium.launch({ headless: process.env.DADI_HEADED !== "1" });
  } catch (ex: any) {
    throw new Failure(`No fallback browser (Chromium did not start: ${String(ex.message).split("\n")[0]}). Run \`npx playwright install chromium\`.`);
  }
  const trace: any[] = [];
  let status = 200;
  let file: { name: string; bytes: number; raw: Buffer } | null = null;
  try {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, acceptDownloads: true, locale: "es-CL" });
    const page: Page = await context.newPage();
    page.on("dialog", (d) => d.accept().catch(() => {})); // "Are you sure?" confirmations
    page.on("response", (r) => {
      if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) {
        status = r.status();
        trace.push({ step: `${r.request().method()} ${new URL(r.url()).pathname}`, status });
      }
    });
    const settle = async () => { await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {}); };
    const act = async (fn: () => Promise<unknown>) => { // a click may navigate, download a file or change nothing visible
      const dl = page.waitForEvent("download", { timeout: 1500 }).catch(() => null);
      await fn();
      const d = await dl;
      if (d) {
        const p = await d.path();
        const raw = p ? await readFile(p) : Buffer.alloc(0);
        file = { name: d.suggestedFilename(), bytes: raw.length, raw };
      }
      await settle();
    };
    const find = async (name: string): Promise<Locator | null> => {
      for (const sel of [`[name="${esc(name)}"]`, `[id="${esc(name)}"]`, `[id="${esc(name.replace(/[$:]/g, "_"))}"]`, `a[href*="${esc(name)}"]`]) {
        const l = page.locator(sel).first();
        if (await l.count()) return l;
      }
      return null;
    };
    if (plan.login) {
      const lg = plan.login;
      await page.goto(lg.page, { waitUntil: "domcontentloaded" });
      await settle();
      const pwd = lg.pass_field ? await find(lg.pass_field) : page.locator("input[type=password]").first();
      if (pwd && (await pwd.count())) {
        const form = pwd.locator("xpath=ancestor::form[1]");
        const scope = (await form.count()) ? form : page;
        const user = lg.user_field ? await find(lg.user_field) : scope.locator("input[type=text],input[type=email],input:not([type])").first();
        if (user) await user.fill(String(lg.user || ""));
        await pwd.fill(String(lg.pass || ""));
        const btn = scope.locator("button[type=submit],input[type=submit],button:not([type]),input[type=image]").first();
        await act(async () => ((await btn.count()) ? btn.click() : pwd.press("Enter")));
        trace.push({ step: "login (browser)", status });
      }
    }
    for (const p of plan.steps) {
      if (p.open) {
        await act(() => page.goto(p.open, { waitUntil: "domcontentloaded" }).catch((e) => { if (!/Download is starting/.test(e.message)) throw e; }));
        continue;
      }
      if (p.fetch) {
        const r = await page.evaluate(async (f: any) => {
          const res = await fetch(f.url, { method: f.method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(f.json) });
          return { status: res.status, text: await res.text() };
        }, p.fetch);
        trace.push({ step: `${p.fetch.method} ${new URL(p.fetch.url).pathname} (fetch in the browser)`, status: r.status });
        continue;
      }
      let lastField: Locator | null = null;
      for (const [name, value] of Object.entries<any>(p.fill || {})) {
        const el = await find(name);
        if (!el) { trace.push({ step: `field ${name}`, error: "not on the page" }); continue; }
        lastField = el;
        const tag = await el.evaluate((e: any) => e.tagName.toLowerCase());
        const type = await el.evaluate((e: any) => (e.type || "").toLowerCase());
        if (tag === "select") {
          await act(async () => { await el.selectOption({ label: String(value) }, { timeout: 3000 }).catch(() => el.selectOption(String(value), { timeout: 3000 })); });
        } else if (type === "checkbox" || type === "radio") {
          if (value && value !== "false" && value !== "0") await el.check();
          else await el.uncheck().catch(() => {});
        } else {
          await el.fill(String(value));
        }
      }
      const target = p.event ? await find(p.event) : p.click ? await find(p.click) : null;
      const isSelect = target ? await target.evaluate((e: any) => e.tagName.toLowerCase() === "select") : false;
      if (target && isSelect) {
        // the select already posted back when the option was chosen
      } else if (target) {
        await act(() => target.click({ timeout: 5000 }));
      } else if (p.event || p.click) {
        trace.push({ step: `control ${p.event || p.click}`, error: "not on the page" });
      } else if (lastField) {
        const lf = lastField;
        await act(() => lf.evaluate((e: any) => e.form && (e.form.requestSubmit ? e.form.requestSubmit() : e.form.submit())));
      }
    }
    const f = file as { name: string; bytes: number; raw: Buffer } | null;
    if (f) {
      return { status: 200, url: page.url(), mime: MIME[extname(f.name).toLowerCase()] || "application/octet-stream", text: "", trace,
        headers: [["Content-Disposition", `attachment; filename=${f.name}`]], raw: f.raw };
    }
    return { status, url: page.url(), mime: "text/html", headers: [], text: await page.content(), raw: Buffer.alloc(0), trace };
  } catch (ex: any) {
    if (ex instanceof Failure) throw ex;
    throw new Failure(`The fallback browser failed too: ${String(ex.message).slice(-400)}`);
  } finally {
    await browser.close();
  }
}
