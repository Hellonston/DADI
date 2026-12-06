// Universal rules: what counts as sensitive, by field name and by value shape. Nothing site-specific lives here.

export type Category =
  | 'PASSWORD' | 'SESSION' | 'COOKIE' | 'AUTH' | 'TOKEN' | 'CSRF' | 'VIEWSTATE'   // secrets: opaque placeholders
  | 'RUT' | 'NAME' | 'EMAIL' | 'PHONE' | 'ADDRESS' | 'AMOUNT' | 'TYPED';          // personal data: fake values

export const SECRET: ReadonlySet<Category> = new Set(['PASSWORD', 'SESSION', 'COOKIE', 'AUTH', 'TOKEN', 'CSRF', 'VIEWSTATE']);

export type KeyClass = Category | 'TOKEN_WEAK' | 'RUT_DV' | 'SEARCH';

export const deaccent = (s: string): string => s.normalize('NFD').replace(/[̀-ͯ]/g, '').normalize('NFC');
export const normKey = (k: string): string => deaccent(k).toLowerCase().replace(/[^a-z0-9]/g, '');

// "ctl00$Main$txtRutEmisor" -> [ctl00, main, txt, rut, emisor]
export function keyWords(k: string): string[] {
  return deaccent(k)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

const has = (words: string[], re: RegExp) => words.some(w => re.test(w));

// Parent keys that say a record describes a person.
const PERSON_CTX = /user|usuario|persona|person|people|contact|cliente|client|receptor|emisor|proveedor|titular|perfil|profile|account|cuenta|^me$|(^|\.)me(\.|$)|owner|author|autor|jwt|claims|userinfo|trabajador|empleado|funcionario|socio|representante|beneficiari|afiliad|paciente|alumno|estudiante|contribuyente|firmante|apoderado|solicitante|destinatari|remitente|integrante|miembro|member|employee|customer|patient|student/;
// Sibling fields that only a person has (a region, a status or a public body has none of them). A RUT counts too:
// a list of parties with RUTs may be a list of people.
const PERSON_SIBLING = /^(apellido|apellidos|apellidopaterno|apellidomaterno|paterno|materno|lastname|surname|familyname|firstname|givenname|nombres|fechanacimiento|nacimiento|birthdate|birthday|sexo|genero|gender|rut|run)$/;

// Classify a field by its name (form field, query param, JSON key, header, input name/id/label).
// `path` holds the parent JSON keys, so {"RolUnico": {"numero": 1}} is a RUT.
// `siblings` and `inList` describe the JSON object the key sits in: a bare "nombre" inside a list of records
// ([{"codigo": 1, "nombre": "Publicada"}, ...]) is a catalog label, not a person, unless the record looks like a person.
export function classifyKey(rawKey: string, path: string[] = [], siblings?: string[], inList = false): KeyClass | null {
  if (!rawKey) return null;
  const n = normKey(rawKey), w = keyWords(rawKey);
  const ctx = path.map(normKey).join('.');
  if (n === 'nombre' || n === 'name' || n === 'nom') {
    const personCtx = PERSON_CTX.test(ctx);
    const personSiblings = !!siblings?.some(k => k !== rawKey && keyWords(k).some(x => PERSON_SIBLING.test(x) || PERSON_SIBLING.test(normKey(k))));
    if (personCtx || personSiblings) return 'NAME';
    // "name" alone is everywhere (products, files, events): only with a person context.
    // "nombre" outside a list (a form field, a profile object) stays a name; inside a list of records it needs evidence.
    return n !== 'name' && !inList ? 'NAME' : null;
  }
  if (n === 'viewstategenerator' || n === 'eventtarget' || n === 'eventargument' || n === 'lastfocus') return null;
  if (/^(viewstate|eventvalidation|previouspage|requestdigest|viewstateencrypted|viewstatefieldcount)$/.test(n) || /^viewstate\d+$/.test(n) || n.endsWith('facesviewstate')) return 'VIEWSTATE';
  if (has(w, /^(pass|passwd|password|pwd|contrasena|clave|claveunica|pin|passcode)$/) || /password|contrasena|passwd/.test(n)) return 'PASSWORD';
  if (/csrf|xsrf|authenticitytoken|requestverificationtoken|antiforgery|nonce/.test(n) || n === 'token' || rawKey === '_token') return 'CSRF';
  if (/sessionid|sessid|jsessionid|phpsessid|aspsessionid|aspnetsessionid|sessiontoken|sessionkey/.test(n) || has(w, /^(session|sid|sess)$/)) return 'SESSION';
  if (/token|bearer|jwt|apikey|accesskey|clientsecret|apisecret|signature|samlresponse|samlrequest|assertion|ticket|authorization|credential/.test(n)
      || has(w, /^(auth|authn|authz|otp|secret|totp)$/)) return 'TOKEN';
  if (/^(code|state|key|hash|sig|hmac|k|s)$/.test(n) || has(w, /^(hash|hmac|sig)$/)) return 'TOKEN_WEAK';
  if (has(w, /^(search|buscar|busqueda|busca|query|q|keyword|keywords|palabra|palabras|filtro|filter|term|terms)$/) && !has(w, /^(rut|mail|correo)$/)) return 'SEARCH';
  if (has(w, /^(dv|dig|digito|dvrut)$/) || /^dv|digitoverificador/.test(n) && n.length <= 14) return 'RUT_DV';
  if (has(w, /^(rut|run)$/) || has(w, /^rut(emisor|receptor|empresa|emp|usuario|contribuyente|cliente|proveedor|persona|titular|rep|representante)?$/)
      || /^rut[a-z]*\d*$/.test(n) && !/^ruta|^rutin/.test(n) || /rolunico/.test(n) || /rolunico/.test(ctx) && /^(numero|num|rut)$/.test(n)) return 'RUT';
  if (/rolunico/.test(ctx) && /^dv$/.test(n)) return 'RUT_DV';
  if (has(w, /^(mail|email|correo|emails|correos)$/) || /email|correoelectronico/.test(n)) return 'EMAIL';
  if (has(w, /^(fono|telefono|phone|celular|movil|mobile|tel|whatsapp|cel|fax)$/) || /telefono|phone|celular|fono/.test(n)) return 'PHONE';
  // Amounts before names: "montoBruto" is an amount, not a RUT or a name.
  if (has(w, /^(monto|montos|amount|total|neto|bruto|retencion|retenido|liquido|sueldo|renta|saldo|honorario|honorarios|valor|precio|price|pago|impuesto|iva|remuneracion|salario|ingreso|ingresos|deuda|cuota|subtotal|exento|afecto)$/)
      || /monto|amount|honorario|remunera|sueldo|salario/.test(n)) return 'AMOUNT';
  const entity = has(w, /^(licitacion|organismo|producto|item|archivo|file|documento|unidad|comuna|region|ciudad|proyecto|servicio|categoria|rubro|banco|tipo|estado|pais|giro|actividad|campo|columna|tabla|reporte|formulario|pagina|menu|plantilla|curso|cargo)$/);
  if (!entity && (has(w, /^(nombre|nombres|apellido|apellidos|apellidopaterno|apellidomaterno|firstname|lastname|fullname|givenname|familyname|displayname|middlename|razonsocial|username|usuario|contribuyente|representante|contacto|receptor|emisor|titular|alias|nickname|nick|preferredusername)$/)
      || /razonsocial|nombrecompleto|apellido|givenname|familyname|fullname|firstname|lastname|displayname/.test(n))) return 'NAME';
  if (has(w, /^(direccion|address|domicilio|calle|street|dir|addr|address1|address2|streetaddress)$/) || /direccion|domicilio|streetaddress/.test(n)) return 'ADDRESS';
  return null;
}

// ---- value shapes ----

export function rutDv(body: string): string {
  let s = 0, m = 2;
  for (let i = body.length - 1; i >= 0; i--) { s += Number(body[i]) * m; m = m === 7 ? 2 : m + 1; }
  const r = 11 - (s % 11);
  return r === 11 ? '0' : r === 10 ? 'K' : String(r);
}

// 12.345.678-5, 12345678-5, 1.234.567-K. The check digit must be valid, which drops most false positives.
export const RUT_RE = /(?:(?<![\p{L}\p{N}.,])|(?<=\\u[0-9a-fA-F]{4})|(?<=\\[nrtbf]))(\d{1,2}\.\d{3}\.\d{3}|\d{7,8})[-‐‑](\d|[kK])(?![\p{L}\p{N}])/gu;

// preferBody: a check-digit field travels next to this value (rut=15000007&dv=6), so digits without a dash are the body.
export function parseRut(v: string, preferBody = false): { body: string; dv: string } | null {
  const s = v.trim().replace(/\s/g, '');
  if (preferBody && /^(\d{1,2}\.?\d{3}\.?\d{3})$/.test(s)) { const body = s.replace(/\./g, '').replace(/^0+/, ''); if (body.length >= 7) return { body, dv: rutDv(body) }; }
  let m = /^(\d{1,2}\.\d{3}\.\d{3}|\d{7,8})[-‐‑]?([\dkK])$/.exec(s);
  if (m) {
    const body = m[1].replace(/\./g, '').replace(/^0+/, '');
    if (body.length >= 6 && rutDv(body) === m[2].toUpperCase()) return { body, dv: rutDv(body) };
  }
  m = /^(\d{1,2}\.?\d{3}\.?\d{3})$/.exec(s);          // body only (the DV travels in another field)
  if (m) { const body = m[1].replace(/\./g, '').replace(/^0+/, ''); if (body.length >= 7) return { body, dv: rutDv(body) }; }
  return null;
}

const FILE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'css', 'js', 'ico', 'bmp', 'tif', 'tiff', 'pdf', 'woff', 'woff2', 'ttf', 'map', 'json', 'html', 'htm', 'aspx', 'php', 'jsp', 'do', 'xml']);
export const EMAIL_RE = /(?:(?<![\w.+%\\-])|(?<=\\u[0-9a-fA-F]{4})|(?<=\\[nrtbf]))[A-Za-z0-9._+-]+(?:%2[Bb][A-Za-z0-9._-]+)?(?:@|%40)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.([A-Za-z]{2,24})(?![\w-])/g;
export const isEmailMatch = (m: string, tld: string): boolean => !FILE_EXT.has(tld.toLowerCase()) && !/^\d+x?$/i.test(m.split(/@|%40/)[0]);

// Left boundaries also accept the end of a JSON escape (\u003e, \n): legacy portals ship HTML inside JSON strings.
// Chilean phones with country code, any grouping: +56 9 1234 5678, +56 2 2345 6789, +56 4 4236 0646, +56 (41) 236 0646, %2B56912345678
export const PHONE_RE = /(?:(?<![\w])|(?<=\\u[0-9a-fA-F]{4})|(?<=\\[nrtbf]))(?:\+|%2[Bb])\s?56(?:[\s.\-()]{0,3}\d){8,10}(?!\d)/g;
// National mobile numbers (9 1234 5678): only replaced when the number is already known as a phone.
export const MOBILE_RE = /(?:(?<![\w+])|(?<=\\u[0-9a-fA-F]{4})|(?<=\\[nrtbf]))9[\s.\-]?\d{4}[\s.\-]?\d{4}(?!\d)/g;
// Amounts with a currency sign: $ 1.234.567, $1234567, $&nbsp;12.000
// The $ must start a token: "10$1234_abc" inside a cookie or an id is not an amount.
export const AMOUNT_RE = /(?:(?<![\p{L}\p{N}_$])|(?<=\\u[0-9a-fA-F]{4})|(?<=\\[nrtbf]))\$(?:\s|&nbsp;|&#160;|\u00a0)?(\d{1,3}(?:\.\d{3})+|\d{4,})(?:,\d{1,2})?(?![\d_\p{L}])/gu;
export const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;

export function entropy(s: string): number {
  const f = new Map<string, number>();
  for (const c of s) f.set(c, (f.get(c) || 0) + 1);
  let e = 0; for (const n of f.values()) { const p = n / s.length; e -= p * Math.log2(p); }
  return e;
}
const OPAQUE_CHARS = /^[A-Za-z0-9+/=_\-.~%!*]+$/;
// Weak token keys (code, state, key...) only redact values that look generated.
export const looksOpaque = (v: string): boolean => v.length >= 8 && OPAQUE_CHARS.test(v) && /\d/.test(v) && /[A-Za-z]/.test(v);
// Fields with no telling name: redact only long, high-entropy values (encrypted query strings, keys, ids that track a person).
export const looksVeryOpaque = (v: string): boolean => v.length >= 32 && OPAQUE_CHARS.test(v) && /\d/.test(v) && /[A-Za-z]/.test(v) && entropy(v) >= 3.8;

export const digitsOf = (v: string): string => v.replace(/\D/g, '');
export const isAmountValue = (v: string): boolean => /^\$?\s?-?[\d.,\s]+$/.test(v.trim()) && digitsOf((/^\$?\s?-?\d+\.\d{1,2}$/.test(v.trim()) ? v.split('.')[0] : v.split(',')[0])).length >= 4;

// Words never treated as a name token, even when a name field holds them.
export const STOPWORDS = new Set(('de del la las los el y e o u da do dos das van von der den di du le san santa sta sr sra srta don dona doña ' +
  'the of and mr mrs ms dr usuario usuaria cliente señor señora senor senora bienvenido bienvenida hola inicio salir cerrar sesion sesión ' +
  'mi mis su sus tu tus al a cuenta perfil empresa persona natural juridica jurídica chile santiago sin nombre null undefined true false test prueba ' +
  'sistema portal sitio plataforma servicio servicios impuestos internos mercado publico público chilecompra gobierno ministerio').split(/\s+/));

// Free text that names the person on screen: "Bienvenido, Daniel Pérez", "Razón social: ACME SpA".
// "Estimado" must open a line or a sentence: "Monto estimado" is an adjective, not a greeting.
// The keyword is matched ignoring case; the name itself must start with capitals (checked case-sensitively).
export const NAME_KEYWORD_RE = /(?:(?:(?<!\p{L})(?:bienvenid[oa]s?|hola|welcome)|(?<=(?:^|[|.!?¡¿>:\n])[ \t]*)estimad[oa]s?)[\s|,:]*(?:(?:sr|sra|srta)\.?\s+|don\s+|doña\s+)?|(?<!\p{L})(?:raz[oó]n social|contribuyente|nombre completo|nombre|usuario|titular|emisor|receptor)\s*:[\s|]*)/giu;
export const NAME_AFTER_RE = /[\p{Lu}][\p{L}'’-]+(?:[ \t]+[\p{Lu}][\p{L}'’.-]+){0,4}/uy;
export function namesInText(plain: string): { name: string; after: string }[] {
  const out: { name: string; after: string }[] = [];
  for (const m of plain.matchAll(NAME_KEYWORD_RE)) {
    NAME_AFTER_RE.lastIndex = m.index! + m[0].length;
    const n = NAME_AFTER_RE.exec(plain);
    if (n) out.push({ name: n[0], after: m[0].replace(/[\s|,:]+$/u, '').replace(/\s+/g, ' ') });
  }
  return out;
}

// "BuscarLicitacion", "userName", "SpA": identifiers glue words with an inner capital; people's names do not
// (except Mc/Mac/O'/D' prefixes). Route names, controller names and field names must never become Name<n>.
export const isIdentifierLike = (t: string): boolean => /\p{Ll}\p{Lu}/u.test(t) && !/^(?:Mc|Mac|O['’]|D['’])\p{Lu}\p{Ll}+$/u.test(t);

// Account fields (usuario, username, alias, nick, login, displayName) hold handles or site modes ("Consulta") as often as
// people: their words yield to the site's vocabulary. Person fields (nombre, apellidos, razón social) always hold people.
export function isAccountKey(rawKey: string): boolean {
  const last = rawKey.split(/[.\[\]]/).filter(Boolean).pop() || rawKey;
  const n = normKey(last), w = keyWords(last);
  return has(w, /^(usuario|usuaria|user|username|login|alias|nick|nickname|preferredusername|displayname|cuenta|account)$/)
    || /usuario|username|nickname|displayname|preferredusername|login/.test(n);
}

export function nameTokens(v: string): string[] {
  return v.split(/[^\p{L}'’-]+/u)
    .map(t => t.replace(/^['’-]+|['’-]+$/g, ''))
    .filter(t => t.length >= 3 && t.length <= 30 && !isIdentifierLike(t)
      && !STOPWORDS.has(t.toLowerCase()) && !STOPWORDS.has(deaccent(t).toLowerCase()));
}
