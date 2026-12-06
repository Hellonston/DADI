// Cua Driver (github.com/trycua/cua, MIT) as the hands of the agent: clicks and typing go through the operating system's
// accessibility layer, in the background, like a person would do them. Playwright keeps recording the network.
// Works with any window Cua can see (this Chromium, other browsers, desktop apps), so the driver is not tied to a site.
// What Cua reads from the screen goes through the anonymizer before the agent sees it (see control.ts).
import { execFile, spawn } from 'node:child_process';

export interface CuaResult { ok: boolean; code: number; json: Record<string, any> | null; error?: string }
export interface CuaWindow { pid: number; window_id: number; title?: string; z_index?: number; on_current_space?: boolean; is_on_screen?: boolean }
export interface CuaElement {
  element_index: number; element_token: string; role: string; subrole?: string; label?: string; title?: string; description?: string;
  value?: string; placeholder?: string; enabled?: boolean; in_web_content?: boolean; depth?: number; parent_index?: number; actions?: string[];
  selected?: boolean;
}

export class Cua {
  readonly session: string;
  readonly bin: string;
  constructor(bin?: string, session?: string) {
    this.bin = bin || process.env.DADI_CUA_BIN || 'cua-driver';
    // Snapshots (element tokens) belong to a session: every call of one capture uses the same label.
    this.session = session || `dadi-${process.pid}`;
  }

  private run(args: string[], timeout = 60000): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise(resolve => {
      execFile(this.bin, args, { timeout, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
        const c = (err as { code?: unknown } | null)?.code;
        const code = !err ? 0 : c === 'ENOENT' ? 127 : typeof c === 'number' ? c : 1;
        resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    });
  }

  // Exit 0 = ok. Exit 1 = refusal or error, JSON on stdout ({status:"refused", refusal:{code,message}} or {code, reason}).
  // Exit 2 / 64 = bad arguments or unknown tool, text on stderr.
  async call(tool: string, args: Record<string, unknown> = {}, timeout?: number): Promise<CuaResult> {
    const r = await this.run(['call', tool, JSON.stringify({ ...args, session: this.session })], timeout);
    let json: Record<string, any> | null = null;
    try { json = JSON.parse(r.stdout); } catch { /* not JSON */ }
    if (r.code === 127) return { ok: false, code: r.code, json, error: `${this.bin} not found (install Cua Driver: https://github.com/trycua/cua)` };
    const refused = json && (json.status === 'refused' || (json.code && !json.delivery && !json.windows && !json.elements));
    if (r.code !== 0 || refused) {
      const msg = json?.refusal ? `${json.refusal.code}: ${json.refusal.message}` : json?.code ? `${json.code}${json.reason ? ` (${json.reason})` : ''}` : (r.stderr || r.stdout).trim().split('\n')[0];
      return { ok: false, code: r.code, json, error: `cua ${tool}: ${msg}`.slice(0, 400) };
    }
    return { ok: true, code: 0, json };
  }

  // The daemon must run for `cua-driver call`. Start it if needed; return a function that stops it only if we started it.
  async ensureDaemon(log: (m: string) => void = () => {}): Promise<() => Promise<void>> {
    const st = await this.run(['status'], 10000);
    if (st.code === 127) throw new Error(`${this.bin} not found (install Cua Driver: https://github.com/trycua/cua)`);
    if (!/not running/i.test(st.stdout + st.stderr)) return async () => {};
    const child = spawn(this.bin, ['serve'], { detached: true, stdio: 'ignore' });
    child.unref();
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 250));
      const s = await this.run(['status'], 5000);
      if (s.code === 0 && !/not running/i.test(s.stdout + s.stderr)) { log('Cua Driver daemon started'); return async () => { await this.run(['stop'], 10000); log('Cua Driver daemon stopped'); }; }
    }
    throw new Error('Cua Driver daemon did not start (try: cua-driver serve)');
  }

  // The window of a process: the one on screen, on the current space, frontmost; prefer a title match.
  async window(pid: number, titleHint = ''): Promise<CuaWindow> {
    let r = await this.call('list_windows', { pid });
    let wins: CuaWindow[] = r.ok ? (r.json?.windows || []) : [];
    if (!wins.length) { r = await this.call('list_windows', {}); wins = r.ok ? (r.json?.windows || []) : []; }
    wins = wins.filter(w => w.pid === pid);
    if (!wins.length) throw new Error(`Cua Driver sees no window for the browser (pid ${pid})${r.error ? `: ${r.error}` : ''}`);
    const visible = wins.filter(w => w.is_on_screen !== false && w.on_current_space !== false);
    const pool = visible.length ? visible : wins;
    const hint = titleHint.trim().slice(0, 30);
    return pool.find(w => hint && (w.title || '').startsWith(hint)) || [...pool].sort((a, b) => (a.z_index ?? 0) - (b.z_index ?? 0))[0];
  }

  async elements(pid: number, windowId: number, query?: string, max = 800): Promise<{ snapshot: string; elements: CuaElement[]; truncated: boolean }> {
    const args: Record<string, unknown> = { pid, window_id: windowId, tree_format: 'elements', include_screenshot: false, max_elements: max, timeout_ms: 4000 };
    if (query) args.query = query;
    const r = await this.call('get_window_state', args);
    if (!r.ok) throw new Error(r.error);
    return { snapshot: r.json!.snapshot_id, elements: r.json!.elements || [], truncated: !!r.json!.truncated };
  }
}

// Playwright key names to Cua Driver key names.
const KEYS: Record<string, string> = {
  enter: 'return', return: 'return', tab: 'tab', escape: 'escape', esc: 'escape', backspace: 'delete', delete: 'forwarddelete',
  arrowdown: 'down', arrowup: 'up', arrowleft: 'left', arrowright: 'right', pagedown: 'pagedown', pageup: 'pageup',
  home: 'home', end: 'end', space: 'space', ' ': 'space',
};
export const cuaKey = (k: string): string => KEYS[k.toLowerCase()] ?? k.toLowerCase();

// A text field shows its placeholder as its value when it is empty.
export const fieldValue = (e: CuaElement): string => (e.value && e.value !== e.placeholder ? e.value : '');
// Editable fields: their value is what was typed or chosen (a static text's value is just page text).
export const isField = (e: CuaElement): boolean => /^AX(TextField|TextArea|ComboBox|SearchField|PopUpButton|DateField|Slider|Stepper)$/.test(e.role) || e.subrole === 'AXSecureTextField';
export const isSecret = (e: CuaElement): boolean => e.subrole === 'AXSecureTextField' || /password|contrase/i.test(e.subrole || '');
export const elementLabel = (e: CuaElement): string => (e.label || e.title || e.description || '').trim();
