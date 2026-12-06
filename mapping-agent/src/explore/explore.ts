// DADI explorer: takes the link of a legacy site, walks it on its own and records a HAR + an action log.
// Generic: knows nothing about the site. Safe by default: it does not submit forms that write data.
// Optional login: DADI_USER and DADI_PASS as environment variables (never on the command line).
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { INIT } from "./instrument.js";
import { scrubRun } from "./scrub.js";

export type ExploreOptions = {
  url: string;
  outDir: string;
  maxPages?: number;
  loginUrl?: string | null;
  allowWrites?: boolean;
  headed?: boolean;
  task?: string;
  log?: (m: string) => void;
};
export type FormRecord = {
  page: string; page_title: string; method: string; action: string; id: string; submits: string[];
  fields: { name: string; type: string; label: string }[]; hidden_fields: string[]; executed: boolean;
};
export type ExploreResult = { outDir: string; pages: number; visited: string[]; forms: number; unsubmitted: number; loggedIn: boolean; scrubbed: number };

// Universal safety rules
const DANGEROUS = /logout|log-out|signout|sign-out|salir|cerrar.?sesi|delete|eliminar|borrar|anular|remove|destroy|unsubscribe|desuscrib/i;
// A POST form is submitted in safe mode only when its own name, action or button says it searches, filters or calculates
// (or it has a search box), and its button does not say it saves, sends, requests or creates anything.
const SAFE_FORM = /search|buscar|busca|query|filtr|consult|find|lookup|calcul|simula|estimat|indicador/i;
const SEARCH_FIELD = /^(q|query|search|buscar|keywords?|palabras?([_-]?clave)?|term|termino|término)$/i;
const WRITE_LABEL = /\b(guardar|grabar|save|enviar|send|submit|solicitar|request|crear|create|registrar|register|agregar|add|comprar|buy|pagar|pay|cotizar|reservar|book|suscribir|subscribe|inscribir|postular|apply|confirmar|confirm|aceptar|accept|actualizar|update|modificar|editar|edit|cambiar|change|nuevo|nueva|new|subir|upload|adjuntar|attach)\b/i;
// Liferay resource phase (p_p_lifecycle=2) only serves data by spec
const READ_ONLY_ACTION = /[?&]p_p_lifecycle=2(&|$)/;
// Language switches: the same site again in another language
const LANG_SWITCH = /(update|set|change|switch|select)[_-]?lang(uage)?\b|\/i18n\/setlang/i; // path-style switches
// a language kept in the query is a switch only when it differs from the page's own language: many portals keep ?lang=es on every link
const LANG_QUERY = /^(languageId|lang|language|locale|lng|hl|culture|idioma)$/i;
/** The language a URL names in its query ("" if none). */
export const langOf = (u: string) => {
  try { for (const [k, v] of new URL(u).searchParams) if (LANG_QUERY.test(k) && v) return v.toLowerCase().slice(0, 2); } catch { /* not a URL */ }
  return "";
};
const LANG_NAME = /^(english|espa[ñn]ol|spanish|portugu[eê]s|fran[cç]ais|deutsch|italiano|en|es|pt|fr|de|it|eng|esp)$/i;
const LANG_SEG = /^(en|es|pt|fr|de|it|zh|ja|ko|ru|ar|nl)([-_][a-z]{2})?$/i;
/** A link to the same content in another language (not followed): hreflang, a setlang-style path, a language name as its
 *  text, a /xx/ path segment other than the start's, or a query language other than the page's own. */
export function isLanguageLink(n: string, text: string, hreflang: string, pageLang: string, startUrl: string): boolean {
  if (hreflang || LANG_SWITCH.test(n) || LANG_NAME.test((text || "").trim())) return true;
  const startSeg = new URL(startUrl).pathname.split("/")[1] || "";
  const ql = langOf(n), cur = pageLang || langOf(startUrl) || (LANG_SEG.test(startSeg) ? startSeg.toLowerCase().slice(0, 2) : "");
  if (ql && cur && ql !== cur) return true;
  const seg = new URL(n).pathname.split("/")[1] || "";
  return LANG_SEG.test(seg) && seg.toLowerCase() !== startSeg.toLowerCase();
}
// Where the data and the forms usually are, versus institutional pages (any site, Spanish or English)
const DATA_HINT = /buscar|busca|search|consult|query|indicador|estad[ií]stic|statistic|dato|data|serie|report|informe|tr[aá]mite|formulario|form|calcul|simula|cotiza|solicitud|request|ingres|acceso|sistema|servicio|online|en-linea|dashboard|listado|catalog|cat[aá]logo|tabla|descarga|download|registro|tarifa|precio/i;
const INSTITUTIONAL = /qui[eé]nes|about|nosotros|historia|history|gobierno-corporativo|governance|corporativ|mision|vision|valores|noticia|news|prensa|press|blog|evento|trabaja|career|empleo|jobs|contacto|contact|privacidad|privacy|t[eé]rminos|terms|cookie|sitemap|mapa-del-sitio|patrimonio|heritage|personas|people|organigrama|memoria|internacional|international|planificacion|strategic/i;
// a file, also when a CMS puts an id after the file name (/documents/1/2/report.pdf/uuid?t=...): never opened
const FILE_EXT = /\.(pdf|zip|rar|7z|exe|msi|dmg|docx?|xlsx?|pptx?|csv|odt|ods|rtf|mp4|mp3|jpg|jpeg|png|gif)(\/|\?|#|$)/i;

/** Submitted in safe mode: GET forms, resource-phase actions, and POST forms whose name, action or button says search/filter/
 *  calculate (or that have a search box) and whose button does not say save, send, request, create... */
export function safeForm(form: { method: string; action: string; id: string; submits: string[]; fields: { name: string; hidden?: boolean }[] }) {
  const label = `${form.id} ${form.submits.join(" ")}`;
  return form.method === "GET" || READ_ONLY_ACTION.test(form.action) ||
    ((SAFE_FORM.test(`${label} ${form.action}`) || form.fields.some((f) => !f.hidden && SEARCH_FIELD.test(f.name))) && !WRITE_LABEL.test(label));
}

function sameSite(u: string, base: string) {
  try {
    const a = new URL(u), b = new URL(base);
    return a.hostname.split(".").slice(-2).join(".") === b.hostname.split(".").slice(-2).join(".");
  } catch { return false; }
}
const normUrl = (u: string | null | undefined) => {
  try { const x = new URL(String(u)); x.hash = ""; return x.toString(); } catch { return null; }
};

function dummyValue(f: any) {
  const k = `${f.type} ${f.name} ${f.id} ${f.label} ${f.placeholder}`.toLowerCase();
  if (/mail/.test(k)) return "test@example.com";
  if (/rut|run\b|dni|documento/.test(k)) return "11.111.111-1";
  if (/fecha|date|desde|hasta/.test(k) || f.type === "date") return new Date().toISOString().slice(0, 10);
  if (/tel|phone|fono|celular/.test(k)) return "+56911111111";
  if (f.type === "number" || /cantidad|monto|qty|numero|n[uú]m/.test(k)) return "1";
  return "test";
}

async function describeForms(page: Page) {
  return page.$$eval("form", (forms: any[]) => forms.map((f: any, i: number) => {
    const fields = [...f.querySelectorAll("input,select,textarea")].map((e: any) => {
      const lbl = e.id && (globalThis as any).document.querySelector(`label[for="${e.id}"]`);
      return { tag: e.tagName.toLowerCase(), type: (e.type || "").toLowerCase(), name: e.name || "", id: e.id || "",
        placeholder: e.placeholder || "", label: lbl ? lbl.innerText.replace(/\s+/g, " ").trim() : "", hidden: e.type === "hidden" };
    });
    const submits = [...f.querySelectorAll("button,input[type=submit],input[type=image]")]
      .map((b: any) => (b.innerText || b.value || b.name || "").replace(/\s+/g, " ").trim()).filter(Boolean);
    return { index: i, method: (f.getAttribute("method") || "GET").toUpperCase(), action: f.action || (globalThis as any).location.href,
      id: f.id || f.getAttribute("name") || "", fields, submits, hasPassword: fields.some((x: any) => x.type === "password") };
  }));
}

async function fillAndSubmit(page: Page, form: any) {
  const loc = page.locator("form").nth(form.index);
  for (const f of form.fields) {
    if (f.hidden || !f.name || ["submit", "button", "image", "reset", "file", "password"].includes(f.type)) continue;
    const el = loc.locator(`[name="${f.name.replace(/"/g, '\\"')}"]`).first();
    try {
      if (f.tag === "select") {
        const vals = await el.locator("option").evaluateAll((os: any[]) => os.map((o) => o.value).filter((v: string) => v !== ""));
        if (vals.length) await el.selectOption(vals[Math.min(1, vals.length - 1)], { timeout: 1500 });
      } else if (f.type === "checkbox" || f.type === "radio") {
        await el.check({ timeout: 1500 });
      } else if (await el.isVisible()) {
        await el.fill(dummyValue(f), { timeout: 1500 });
      }
    } catch { /* field not interactable: skipped */ }
  }
  const btn = loc.locator("button[type=submit],input[type=submit],button:not([type]),input[type=image]").first();
  await Promise.all([
    page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {}),
    (await btn.count()) ? btn.click({ timeout: 3000 }).catch(() => loc.evaluate((f: any) => f.submit())) : loc.evaluate((f: any) => f.submit()),
  ]);
  await page.waitForTimeout(800);
}

export async function explore(o: ExploreOptions): Promise<ExploreResult> {
  const say = o.log || ((m: string) => console.log(m));
  const maxPages = o.maxPages ?? 20;
  const startUrl = o.url, outDir = o.outDir;
  const taskWords = new Set((o.task || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
    .split(/[^a-z0-9]+/).filter((w) => w.length >= 4));
  mkdirSync(outDir, { recursive: true });
  const actionsFile = join(outDir, "actions.jsonl");
  writeFileSync(actionsFile, "");
  const log = (a: unknown) => appendFileSync(actionsFile, JSON.stringify(a) + "\n");
  const intent = (text: string, extra: Record<string, unknown> = {}) => log({ kind: "intent", t: Date.now(), intent: String(text).replace(/\s+/g, " ").trim(), ...extra });
  const formsSeen: FormRecord[] = [];

  const login = async (page: Page) => {
    const user = process.env.DADI_USER, pass = process.env.DADI_PASS;
    if (!user || !pass) return false;
    await page.goto(o.loginUrl || startUrl, { waitUntil: "domcontentloaded" });
    const pwd = page.locator("input[type=password]").first();
    if (!(await pwd.count())) { say("No password field found; continuing without login."); return false; }
    intent("log in");
    const form = pwd.locator("xpath=ancestor::form[1]");
    const scope = (await form.count()) ? form : page;
    await scope.locator("input[type=email],input[type=text],input:not([type])").first().fill(user);
    await pwd.fill(pass);
    const btn = scope.locator("button[type=submit],input[type=submit],button:not([type])").first();
    await Promise.all([page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {}),
      (await btn.count()) ? btn.click() : pwd.press("Enter")]);
    await page.waitForTimeout(1000);
    say(`Login submitted. Current page: ${page.url()}`);
    return true;
  };

  const browser = await chromium.launch({ headless: !o.headed });
  const visited = new Set<string>();
  let loggedIn = false;
  try {
    const context = await browser.newContext({ recordHar: { path: join(outDir, "network.har"), content: "embed" }, ignoreHTTPSErrors: true, locale: "es-CL" });
    await context.exposeBinding("__dadiLog", (_s, a) => log(a));
    await context.addInitScript(INIT);
    const page = await context.newPage();
    page.on("dialog", (d) => d.dismiss().catch(() => {}));
    log({ kind: "start", t: Date.now(), page: startUrl });
    loggedIn = await login(page);

    // Priority instead of plain breadth-first: pages with data or forms first, institutional pages last,
    // words of the person's task count, and no section is explored too deeply before the others.
    const queue: { url: string; sc: number; i: number }[] = [];
    const queued = new Set<string>(), formsDone = new Set<string>(), sections = new Map<string, number>();
    let order = 0;
    const section = (u: string) => { const p = new URL(u).pathname.split("/").filter(Boolean); return new URL(u).host + "/" + p.slice(0, 2).join("/"); };
    const score = (u: string, text: string, richPage: boolean) => {
      const hay = (decodeURIComponent(new URL(u).pathname + " " + new URL(u).search) + " " + text).toLowerCase();
      const plain = hay.normalize("NFD").replace(/[̀-ͯ]/g, "");
      let sc = 0;
      if (DATA_HINT.test(hay)) sc += 3;
      if (INSTITUTIONAL.test(hay)) sc -= 2;
      if (new URL(u).search) sc += 1;
      sc += Math.min(6, 2 * [...taskWords].filter((w) => plain.includes(w)).length);
      if (richPage) sc += 1;
      return sc;
    };
    const push = (u: string | null, text = "", richPage = false) => {
      if (!u || queued.has(u) || visited.has(u)) return;
      queued.add(u);
      let sc: number;
      try { sc = score(u, text, richPage); } catch { sc = 0; } // a malformed %-escape in the URL
      queue.push({ url: u, sc, i: order++ });
    };
    const pop = () => {
      let best = -1, bestSc = -Infinity;
      queue.forEach((q, k) => {
        const sc = q.sc - Math.max(0, (sections.get(section(q.url)) || 0) - 1); // spread across sections
        if (sc > bestSc || (sc === bestSc && q.i < queue[best].i)) { best = k; bestSc = sc; }
      });
      return queue.splice(best, 1)[0].url;
    };
    if (page.url() !== "about:blank") push(normUrl(page.url()), "", true);
    push(normUrl(startUrl), "", true);
    while (queue.length && visited.size < maxPages) {
      const url = normUrl(pop());
      if (!url || visited.has(url) || DANGEROUS.test(url) || FILE_EXT.test(url) || !sameSite(url, startUrl)) continue;
      visited.add(url);
      sections.set(section(url), (sections.get(section(url)) || 0) + 1);
      const u0 = new URL(url);
      const qk = [...u0.searchParams.keys()];
      intent(`view ${u0.pathname}${qk.length ? "?" + qk.map((k) => k + "={…}").join("&") : ""}`);
      try {
        const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20000 });
        await page.waitForLoadState("networkidle", { timeout: 6000 }).catch(() => {});
        const title = (await page.title()).trim() || new URL(url).pathname;
        say(`[${visited.size}/${maxPages}] ${resp ? resp.status() : "?"} ${url}`);

        const forms = await describeForms(page);
        const editable = (f: any) => f.fields.filter((x: any) => x.name && !x.hidden && !["submit", "button", "image", "reset"].includes(x.type));
        const rich = forms.some((f) => editable(f).length) || (await page.$$eval("table", (ts: any[]) => ts.filter((t) => t.rows.length > 2).length)) > 0;
        const pageLang = langOf(page.url()) || String(await page.evaluate(() => (globalThis as any).document.documentElement.lang || "").catch(() => "")).toLowerCase().slice(0, 2);
        const links = await page.$$eval("a[href]", (as: any[]) => as.map((a) => ({ href: a.href, text: (a.innerText || a.title || "").trim().slice(0, 60),
          hreflang: a.getAttribute("hreflang") || "" })));
        for (const l of links) {
          const n = normUrl(l.href);
          if (n && /^https?:/.test(n) && !visited.has(n) && sameSite(n, startUrl) && !DANGEROUS.test(n + " " + l.text) && !FILE_EXT.test(n) &&
            !isLanguageLink(n, l.text, l.hreflang, pageLang, startUrl)) push(n, l.text, rich);
        }

        for (const form of forms) {
          const sig = `${form.method} ${form.action.split("?")[0]} ${form.fields.map((f: any) => f.name).sort().join(",")}`;
          // a form with nothing a person types or picks (only hidden fields and buttons, often action="#") is not an action
          if (formsDone.has(sig) || form.hasPassword || !editable(form).length) continue;
          formsDone.add(sig);
          const text = `${form.id} ${form.action} ${form.submits.join(" ")} ${form.fields.map((f: any) => f.name + " " + f.label + " " + f.placeholder).join(" ")}`;
          const safe = safeForm(form);
          const risky = DANGEROUS.test(text);
          const record: FormRecord = { page: url, page_title: title, method: form.method, action: form.action, id: form.id,
            submits: form.submits, fields: form.fields.filter((f: any) => !f.hidden).map((f: any) => ({ name: f.name, type: f.type, label: f.label || f.placeholder })),
            hidden_fields: form.fields.filter((f: any) => f.hidden).map((f: any) => f.name), executed: false };
          if ((safe && !risky) || (o.allowWrites && !risky)) {
            // effect "read": submitted because it looks read-only (search, filter, calculator), not because writes are allowed
            intent(`form "${form.submits[0] || form.id || "unnamed"}" ${form.method} ${new URL(form.action).pathname}`, safe && !risky ? { effect: "read" } : {});
            await fillAndSubmit(page, form);
            record.executed = true;
            if (page.url() !== url) {
              intent(`view ${u0.pathname}`);
              await page.goto(url, { waitUntil: "domcontentloaded" }).catch(() => {});
            }
          }
          formsSeen.push(record);
        }
      } catch (e: any) {
        say(`  error on ${url}: ${String(e.message).split("\n")[0]}`);
      }
    }
    writeFileSync(join(outDir, "forms.json"), JSON.stringify(formsSeen, null, 1));
    await context.close(); // writes the HAR
  } finally {
    await browser.close();
  }
  const scrubbed = scrubRun(outDir);
  const unsubmitted = formsSeen.filter((f) => !f.executed).length;
  say(`Done: ${visited.size} pages, ${formsSeen.length} forms (${unsubmitted} write forms not submitted, see forms.json) -> ${outDir}`);
  return { outDir, pages: visited.size, visited: [...visited], forms: formsSeen.length, unsubmitted, loggedIn, scrubbed };
}
