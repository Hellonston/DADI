import { parseDocument } from 'htmlparser2';

const children = (node, names) => (node.children ?? []).filter(child => names.includes(child.name));
function* descendants(node) {
  for (const child of node.children ?? []) {
    yield child;
    if (child.name !== 'template') yield* descendants(child);
  }
}
const text = node => node.type === 'text' ? node.data :
  ['script','style','template'].includes(node.name) ? '' :
    (node.children ?? []).map(text).join(node.name === 'br' ? ' ' : '');
const label = node => text(node).replace(/\s+/g,' ').trim();
const terms = s => String(s ?? '').normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
const banned = new Set(['constructor','prototype','__proto__']);

export function pageHeadings(html) {
  return [...descendants(parseDocument(html))].filter(node => ['title','h1','h2'].includes(node.name)).map(label).filter(Boolean).slice(0,8);
}

export function challengePage(html) {
  const doc = parseDocument(html);
  for (const node of descendants(doc)) {
    const { id = '', class: classes = '', src = '' } = node.attribs ?? {};
    if (/\b(?:g-recaptcha|h-captcha|cf-turnstile|challenge-form)\b/i.test(id + ' ' + classes) ||
        (node.name === 'iframe' && /recaptcha|hcaptcha|challenges\.cloudflare\.com/i.test(src)) ||
        (['title','h1'].includes(node.name) && /captcha|just a moment|verify (?:that )?you are human|verifique que es humano|access denied|too many requests/i.test(label(node)))) return true;
  }
  return false;
}

function cells(tr) {
  const cells = children(tr,['th','td']);
  if (cells.some(node => Number(node.attribs.rowspan ?? '1') !== 1)) return [];
  const spans = cells.map(node => Number(node.attribs.colspan ?? '1'));
  if (spans.some(n => !Number.isInteger(n) || n < 1 || n > 128)) return [];
  return cells.flatMap((node,i) => Array(spans[i]).fill(label(node)));
}

function asTable(node) {
  if (node.attribs.role === 'presentation' || [...descendants(node)].some(child => child.name === 'table')) return null;
  const tr = children(node,['tr','thead','tbody']).flatMap(child => child.name === 'tr' ? [child] : children(child,['tr']));
  const rows = tr.map(cells);
  const width = rows.reduce((max,row) => Math.max(max,row.length),0);
  if (rows.length < 2 || width < 2 || width > 128) return null;
  const head = tr.findIndex((row,i) => rows[i].length === width && children(row,['th','td']).length > 1 &&
    (row.parent?.name === 'thead' || children(row,['th']).length === children(row,['th','td']).length));
  const index = head < 0 ? rows.findIndex(row => row.length === width) : head;
  const header = rows[index];
  const data = rows.slice(index + 1);
  if (!data.length || data.some(row => row.length !== width)) return null;
  const used = new Set();
  const columns = header.map((name,i) => {
    const base = !name || banned.has(name) || /[\u0000-\u001f\u007f]/.test(name) ? 'column_' + (i + 1) : name;
    let unique = base;
    for (let n = 2; used.has(unique); n++) unique = base + '_' + n;
    used.add(unique);
    return unique;
  });
  return {columns, rows:data.map(row => Object.fromEntries(columns.map((column,i) => [column,row[i]]))),
    hint:[...children(node,['caption']).map(label),...columns].join(' ')};
}

export function projectHtmlTable(html, {task, columns} = {}) {
  if (challengePage(html)) throw Error('Portal returned a challenge page');
  const keywords = new Set(terms(task));
  const tables = [...descendants(parseDocument(html))].filter(node => node.name === 'table').map(asTable).filter(Boolean)
    .filter(table => !columns || (columns.length === table.columns.length && columns.every((name,i) => table.columns[i] === name)));
  const score = table => new Set(terms(table.hint).filter(word => keywords.has(word))).size;
  const compare = (a,b) => score(b) - score(a) || b.rows.length * b.columns.length - a.rows.length * a.columns.length;
  tables.sort(compare);
  if (!tables.length) throw Error('No HTML result table matches the output schema');
  if (tables.length > 1 && compare(tables[0],tables[1]) === 0) throw Error('HTML result table is ambiguous');
  const { columns: names, rows } = tables[0];
  return {columns:names, rows};
}
