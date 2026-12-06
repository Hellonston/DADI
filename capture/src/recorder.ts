// Records a real browser session in memory: HAR entries with bodies, the UI action log, and a snapshot (screenshot + HTML
// + text boxes) after each page load and each action. Nothing raw is ever written to disk; the caller anonymizes the result.
import { chromium, type Browser, type BrowserContext, type Page, type Request, type Frame } from 'playwright';
import type { Har, HarEntry, HarPage, NameValue, UiAction, RawSnapshot, Rect } from './har.ts';
import { INIT_SCRIPT, COLLECT_SCRIPT, HIDE_TOOLBAR_CSS } from './instrument.ts';

const MAX_TEXT_BODY = 8 * 1024 * 1024;
const TEXT_MIME = /^text\/|json|javascript|ecmascript|xml|x-www-form-urlencoded|html|svg/i;

export interface CaptureOptions {
  url: string; headless?: boolean; channel?: string; screenshots?: boolean;
  log?: (msg: string) => void;
  args?: string[];                        // extra browser flags (tests use a DevTools port)
}
export interface RawCapture { har: Har; actions: UiAction[]; snapshots: RawSnapshot[]; passes: string[]; finishedBy: string }
export interface CaptureHandle {
  context: BrowserContext; page: Page;
  finished: Promise<string>;              // resolves when the person finishes (toolbar, all windows closed, Ctrl+C)
  finish(reason: string): void;
  setPass(kind: 'next-pass' | 'error-pass'): string;
  mark(): void;
  pass(): string;
  actions(): UiAction[];
  pages(): Page[];
  currentPage(): Page | null;
  setCurrent(p: Page): void;
  browserPid(): Promise<number | null>;    // OS process of the browser (for drivers that act through the OS, like Cua Driver)
  stop(): Promise<RawCapture>;
}

function decodeBody(buf: Buffer, contentType: string): string {
  const cs = /charset=["']?([\w-]+)/i.exec(contentType)?.[1]?.toLowerCase() || 'utf-8';
  try { return new TextDecoder(cs === 'iso-8859-1' || cs === 'latin1' ? 'windows-1252' : cs).decode(buf); }
  catch { return new TextDecoder('utf-8').decode(buf); }
}
const header = (hs: NameValue[], n: string) => hs.find(h => h.name.toLowerCase() === n)?.value || '';

export async function startCapture(opts: CaptureOptions): Promise<CaptureHandle> {
  const log = opts.log || (() => {});
  // Our own Ctrl+C handler finishes the capture; Playwright's would exit(130) before the anonymized copy is written.
  const browser: Browser = await chromium.launch({ headless: !!opts.headless, channel: opts.channel, args: opts.args, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
  const browserVersion = browser.version();
  const context = await browser.newContext({ viewport: opts.headless ? { width: 1366, height: 900 } : null, acceptDownloads: false });   // downloads are logged by name only: a receipt PDF never touches the disk
  const entries: HarEntry[] = [], actions: UiAction[] = [], snapshots: RawSnapshot[] = [];
  const pages: HarPage[] = []; const pageIds = new WeakMap<Page, string>();
  const started = new WeakMap<Request, { at: Date; pass: string; action: number }>();
  const pending = new Set<Promise<void>>();
  const passes = ['setup']; let pass = 'setup', nPass = 0, nError = 0;
  let finishResolve: (r: string) => void = () => {}; let finishedBy = '';
  const finished = new Promise<string>(r => { finishResolve = r; });
  const finish = (reason: string) => { if (!finishedBy) { finishedBy = reason; finishResolve(reason); } };

  const pushAction = (a: UiAction) => { a.i = actions.length; a.pass = pass; actions.push(a); return a.i; };

  const setPass = (kind: 'next-pass' | 'error-pass') => {
    pass = kind === 'next-pass' ? `pass${++nPass}` : `error${++nError}`;
    passes.push(pass); pushAction({ kind: 'pass', t: Date.now(), intent: pass });
    log(`now recording ${pass}`);
    return pass;
  };

  await context.exposeBinding('__dadiLog', (src, a: UiAction) => {
    pushAction(a);
    if (a.kind === 'click' || a.kind === 'change' || a.kind === 'submit' || a.kind === 'key') schedule(src.page, `${a.kind}`, 1200);
  });
  await context.exposeBinding('__dadiControl', (src, cmd: string) => {
    if (cmd === 'next-pass' || cmd === 'error-pass') { setPass(cmd); schedule(src.page, 'pass', 300); }
    else if (cmd === 'mark') mark(src.page);
    else if (cmd === 'finish') { setTimeout(() => finish('toolbar'), 50); return 'finishing'; }
    return pass;
  });
  await context.addInitScript(INIT_SCRIPT);
  const mark = (p: Page | null) => { if (!p) return; pushAction({ kind: 'intent', t: Date.now(), page: p.url(), intent: 'step' }); schedule(p, 'mark', 100); };

  // ---------------- network ----------------
  context.on('request', r => started.set(r, { at: new Date(), pass, action: actions.length - 1 }));
  const record = async (req: Request, failed: boolean) => {
    const meta = started.get(req) || { at: new Date(), pass, action: actions.length - 1 };
    const resp = failed ? null : await req.response().catch(() => null);
    const reqHeaders = await req.headersArray().catch(() => [] as NameValue[]);
    const resHeaders = resp ? await resp.headersArray().catch(() => [] as NameValue[]) : [];
    const ct = header(resHeaders, 'content-type');
    let content: HarEntry['response']['content'] = { size: 0, mimeType: ct.split(';')[0] || '' };
    if (resp && !(resp.status() >= 300 && resp.status() < 400)) {
      const buf = await resp.body().catch(() => null);
      if (buf) {
        content.size = buf.length;
        if (TEXT_MIME.test(ct) && buf.length <= MAX_TEXT_BODY) content = { ...content, mimeType: ct, text: decodeBody(buf, ct) };
        // Binary bodies (PDFs, images, fonts, files) are never written out: keep their size only, not the bytes.
        else content = { ...content, mimeType: ct, comment: 'binary body not kept' };
      }
    }
    const post = req.postDataBuffer();
    const reqCt = header(reqHeaders, 'content-type');
    const timing = req.timing();
    const total = timing.responseEnd > 0 ? timing.responseEnd : 0;
    let pageref: string | undefined;
    try { const p = req.frame().page(); pageref = pageIds.get(p); } catch { /* service worker */ }
    const url = req.url();
    entries.push({
      pageref, startedDateTime: meta.at.toISOString(), time: total,
      request: {
        method: req.method(), url, httpVersion: 'HTTP/1.1', cookies: [], headers: reqHeaders,
        queryString: [], headersSize: -1, bodySize: post ? post.length : 0,
        postData: post ? { mimeType: reqCt, text: decodeBody(post, reqCt) } : undefined,
      },
      response: {
        status: resp ? resp.status() : 0, statusText: resp ? resp.statusText() : '', httpVersion: 'HTTP/1.1',
        cookies: [], headers: resHeaders, content, redirectURL: header(resHeaders, 'location'), headersSize: -1, bodySize: content.size,
        ...(failed ? { _failureText: req.failure()?.errorText || 'failed' } : {}),
      },
      cache: {}, timings: { send: 0, wait: Math.max(0, timing.responseStart - timing.requestStart), receive: Math.max(0, timing.responseEnd - timing.responseStart) },
      _resourceType: req.resourceType(), _dadiPass: meta.pass, _dadiAction: meta.action,
    });
  };
  const track = (p: Promise<void>) => { pending.add(p); p.catch(() => {}).finally(() => pending.delete(p)); };
  context.on('requestfinished', r => track(record(r, false)));
  context.on('requestfailed', r => track(record(r, true)));

  // ---------------- snapshots ----------------
  // One debounce timer per page and per kind of trigger: a page load is never cancelled by a click that follows it.
  const timers = new WeakMap<Page, Map<string, NodeJS.Timeout>>();
  let busy = Promise.resolve();
  const schedule = (page: Page, trigger: string, delay: number) => {
    if (opts.screenshots === false || page.isClosed()) return;
    const group = trigger === 'load' ? 'load' : 'action';
    const m = timers.get(page) || new Map<string, NodeJS.Timeout>(); timers.set(page, m);
    clearTimeout(m.get(group));
    m.set(group, setTimeout(() => { busy = busy.then(() => snap(page, trigger)).catch(() => {}); track(busy); }, delay));
  };
  // Boxes are collected right before AND right after the screenshot and merged, so text that moved or a field filled in
  // between is still covered; if the page scrolled meanwhile the shot is retaken once, then dropped.
  const snap = async (page: Page, trigger: string) => {
    if (page.isClosed()) return;
    const title = await page.title().catch(() => '');
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = await collectBoxes(page); if (!before) return;
      const png = await page.screenshot({ style: HIDE_TOOLBAR_CSS, timeout: 8000 }).catch(() => undefined);
      const after = await collectBoxes(page); if (!after) return;
      const moved = before.scroll !== after.scroll;
      if (moved && attempt === 0) continue;
      const s: RawSnapshot = { i: snapshots.length, pass, trigger, url: page.url(), title, t: Date.now(), dpr: after.dpr,
        texts: [...before.texts, ...after.texts], inputs: [...before.inputs, ...after.inputs], opaque: [...before.opaque, ...after.opaque],
        png: moved ? undefined : png };
      s.html = await page.content().catch(() => undefined);
      if (s.png || s.html) snapshots.push(s);
      return;
    }
  };

  // ---------------- pages ----------------
  let current: Page | null = null;
  const wire = (page: Page) => {
    current = page;
    const id = `page_${pages.length + 1}`; pageIds.set(page, id);
    pages.push({ id, startedDateTime: new Date().toISOString(), title: '', pageTimings: {} });
    page.on('framenavigated', f => { if (f === page.mainFrame()) { current = page; pushAction({ kind: 'navigate', t: Date.now(), page: f.url() }); } });
    page.on('load', async () => {
      const p = pages.find(x => x.id === id); if (p) p.title = await page.title().catch(() => p.title);
      schedule(page, 'load', 700);
    });
    page.on('download', d => pushAction({ kind: 'download', t: Date.now(), page: page.url(), filename: d.suggestedFilename() }));
    // Never accept a confirm or a prompt on the person's behalf: a final "Emit?" or "Send?" dialog gets dismissed.
    page.on('dialog', async d => {
      pushAction({ kind: 'dialog', t: Date.now(), page: page.url(), dialog: d.type(), message: d.message().slice(0, 300) });
      if (d.type() === 'alert' || d.type() === 'beforeunload') await d.accept().catch(() => {}); else await d.dismiss().catch(() => {});
    });
    page.on('close', () => {
      if (current === page) current = context.pages().at(-1) ?? null;
      if (context.pages().length === 0) finish('all windows closed');
    });
  };
  context.on('page', wire);
  browser.on('disconnected', () => finish('browser closed'));

  const page = await context.newPage();
  pushAction({ kind: 'start', t: Date.now(), page: opts.url });
  await page.goto(opts.url, { timeout: 60000 }).catch(e => log(`first load: ${String(e).split('\n')[0]}`));

  const stop = async (): Promise<RawCapture> => {
    finish(finishedBy || 'stopped');
    const deadline = Date.now() + 8000;
    while (pending.size && Date.now() < deadline) await Promise.race([Promise.allSettled([...pending]), new Promise(r => setTimeout(r, 500))]);
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
    entries.sort((a, b) => a.startedDateTime.localeCompare(b.startedDateTime));
    const har: Har = { log: { version: '1.2', creator: { name: 'dadi capture', version: '0.1.0' }, browser: { name: 'chromium', version: browserVersion }, pages, entries } };
    return { har, actions, snapshots, passes, finishedBy };
  };

  return {
    context, page, finished, finish, setPass, stop,
    mark: () => mark(current), pass: () => pass, actions: () => actions,
    pages: () => context.pages(), currentPage: () => (current && !current.isClosed() ? current : context.pages().at(-1) ?? null),
    setCurrent: (p: Page) => { current = p; },
    browserPid: async () => {
      try {
        const cdp = await browser.newBrowserCDPSession();
        const info = await cdp.send('SystemInfo.getProcessInfo') as { processInfo: { type: string; id: number }[] };
        await cdp.detach().catch(() => {});
        return info.processInfo.find(p => p.type === 'browser')?.id ?? null;
      } catch { return null; }
    },
  };
}

// Text and input boxes of a page and all its frames (offset into page coordinates); a frame that cannot be read is opaque.
export async function collectBoxes(page: Page): Promise<{ texts: RawSnapshot['texts']; inputs: RawSnapshot['inputs']; opaque: Rect[]; dpr: number; scroll: string } | null> {
  type D = { texts: RawSnapshot['texts']; inputs: RawSnapshot['inputs']; dpr: number; scroll?: string };
  const frameData = (f: Frame): Promise<D | null> =>
    f.evaluate(`(() => { const d = (${COLLECT_SCRIPT})(); d.scroll = scrollX + ',' + scrollY; return d; })()`).then(x => x as D).catch(() => null);
  if (page.isClosed()) return null;
  const main = await frameData(page.mainFrame()); if (!main) return null;
  const out = { texts: [...main.texts], inputs: [...main.inputs], opaque: [] as Rect[], dpr: main.dpr, scroll: main.scroll || '' };
  for (const f of page.frames()) {
    if (f === page.mainFrame()) continue;
    const box = await f.frameElement().then(el => el.boundingBox()).catch(() => null);
    if (!box || box.width < 2 || box.height < 2) continue;
    const d = await frameData(f);
    const off = (r: Rect): Rect => ({ x: r.x + box.x, y: r.y + box.y, w: r.w, h: r.h });
    if (!d) { out.opaque.push({ x: box.x, y: box.y, w: box.width, h: box.height }); continue; }
    out.texts.push(...d.texts.map(t => ({ t: t.t, r: t.r.map(off) })));
    out.inputs.push(...d.inputs.map(i => ({ ...i, r: off(i.r) })));
    out.scroll += `|${d.scroll || ''}`;
  }
  return out;
}
