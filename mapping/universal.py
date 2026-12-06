"""Reglas universales de DADI: valen para cualquier sitio y cualquier stack, sin nada específico de un portal.

Las usan mapper.py (al mapear) y dadi_run.py (al repetir), para que los dos lean las respuestas igual.

La lista de hosts de telemetría, las rutas de telemetría propias y la inferencia de ids en rutas
vienen de har2sdk (MIT, Copyright (c) 2026 Mersbyte, https://github.com/Mersbyte/har2sdk),
portadas a Python. Ver NOTICE.
"""
import json, re
from html.parser import HTMLParser
from urllib.parse import parse_qsl, urlsplit

# ---------------------------------------------------------------- ruido (har2sdk, MIT)
TRACKER_HOSTS = [
    "google-analytics.com", "analytics.google.com", "googletagmanager.com", "doubleclick.net", "googlesyndication.com",
    "googleadservices.com", "adservice.google.com", "stats.g.doubleclick.net", "facebook.net", "connect.facebook.net",
    "segment.io", "segment.com", "mixpanel.com", "amplitude.com", "hotjar.com", "hotjar.io", "sentry.io", "fullstory.com",
    "datadoghq.com", "datadoghq.eu", "browser-intake-datadoghq.com", "nr-data.net", "newrelic.com", "clarity.ms",
    "bat.bing.com", "ads.linkedin.com", "analytics.tiktok.com", "intercom.io", "intercomcdn.com", "launchdarkly.com",
    "posthog.com", "heapanalytics.com", "quantserve.com", "scorecardresearch.com", "cloudflareinsights.com", "rum.hlx.page",
    "m.stripe.network", "pendo.io", "logrocket.io", "lr-ingest.io", "bugsnag.com", "rollbar.com", "onesignal.com",
    "branch.io", "appsflyer.com", "adjust.com", "criteo.com", "taboola.com", "outbrain.com",
    "firebaselogging-pa.googleapis.com", "firebaselogging.googleapis.com", "firebaseinstallations.googleapis.com",
    "recaptcha.net", "mc.yandex.ru", "mc.yandex.com", "r.stripe.com", "m.stripe.com", "cookielaw.org", "onetrust.com",
    "tr.snapchat.com", "sc-static.net", "ct.pinterest.com", "analytics.twitter.com", "ads-twitter.com",
    "track.hubspot.com", "hs-analytics.net", "hs-banner.com", "optimizely.com", "braze.com", "braze.eu",
    "statsigapi.net", "plausible.io", "stats.wp.com", "mxpnl.com", "sentry-cdn.com", "smartlook.com", "mouseflow.com",
    "adsrvr.org", "doubleverify.com", "cookiebot.com", "usercentrics.eu", "trustarc.com",
    # además de har2sdk: frecuentes en portales de LatAm
    "fonts.googleapis.com", "fonts.gstatic.com", "matomo.cloud", "piwik.pro", "yandex.ru", "zopim.com", "tawk.to",
]


def is_tracker_host(host):
    h = (host or "").lower().split(":")[0]
    return any(h == t or h.endswith("." + t) for t in TRACKER_HOSTS)


def fire_and_forget(method, status, res_text, res_json):
    """Un POST/PUT cuya respuesta no trae datos (204, vacía o un {ok} pelado): así se ven los beacons."""
    if method in ("GET", "HEAD", "DELETE"):
        return False
    if status in (202, 204) or not (res_text or "").strip():
        return True
    if res_json is not None:
        return isinstance(res_json, dict) and len(res_json) <= 2
    return False


def first_party_telemetry(method, host, path, query, status, res_text, res_json):
    """Telemetría que vive en el mismo origen del sitio (rutas conocidas de har2sdk)."""
    qk = [k for k, _ in parse_qsl(query or "")]
    hn = (host or "").split(":")[0]
    if re.search(r"^/(g|j|r)/collect$|^/collect$", path) and ("tid" in qk or "v" in qk or method == "POST"):
        return True
    if re.search(r"^/_vercel/(insights|speed-insights)(/|$)|^/cdn-cgi/(rum|challenge-platform|beacon|trace)(/|$)", path):
        return True
    if re.search(r"^/api/\d+/(envelope|store)/?$", path) and method == "POST":
        return True
    if re.search(r"(^|/)(rum|beacon|telemetry)(/|$)", path) and fire_and_forget(method, status, res_text, res_json):
        return True
    if hn == "play.google.com" and path == "/log":
        return True
    if re.search(r"(^|\.)(google|gstatic)\.com$", hn) and path.startswith("/recaptcha/"):
        return True
    return False


STATIC_EXT = re.compile(r"\.(js|mjs|cjs|css|map|png|jpe?g|gif|svg|webp|avif|ico|bmp|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|ogg|m4a|wasm)$", re.I)
STATIC_MIME = re.compile(r"^(image|font|audio|video)/|javascript|ecmascript|text/css", re.I)

# ---------------------------------------------------------------- ids en rutas (har2sdk, MIT)
_UUID = re.compile(r"^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$", re.I)
_INT = re.compile(r"^-?\d+$")
_HEXID = re.compile(r"^[0-9a-f]{12,}$", re.I)
_ULID = re.compile(r"^[0-9A-HJKMNP-TV-Z]{26}$")
_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}([T ][\d:.]+Z?)?$")
_PREFIXED = re.compile(r"^[A-Za-z]{1,6}[_-][A-Za-z0-9]{6,}$")
_VERSION = re.compile(r"^v\d+(\.\d+)*$", re.I)
_EMAIL = re.compile(r"^[^\s@/]+@[^\s@/]+\.[A-Za-z]{2,}$")
_PHONE = re.compile(r"^\+\d{7,15}$")
_API_WORD = re.compile(r"^(api|apis|rest|version|versions|v)$", re.I)
_RUT = re.compile(r"^\d{1,2}\.?\d{3}\.?\d{3}-[\dkK]$")  # además de har2sdk: RUT/RUN chileno


def looks_like_words(seg):
    runs = re.findall(r"[A-Z]?[a-z]+|[A-Z]+(?![a-z])", seg)
    wordy = sum(len(r) for r in runs if len(r) >= 3 and re.search(r"[aeiouy]", r, re.I))
    total = len(re.sub(r"[^A-Za-z0-9]", "", seg)) or 1
    return wordy / total >= 0.7


def is_value_segment(seg, prev=None):
    """¿Este segmento de ruta es un valor (id) y no el nombre de un recurso?"""
    if not seg or _VERSION.match(seg):
        return False
    if re.search(r"\s", seg.strip()) or len(seg) > 80:
        return True
    if _DATE.match(seg) or _EMAIL.match(seg) or _PHONE.match(seg) or _RUT.match(seg) or _UUID.match(seg) or _ULID.match(seg):
        return True
    if re.match(r"^\d$", seg) and prev and _API_WORD.match(prev):
        return False
    if _INT.match(seg):
        return True
    if _HEXID.match(seg) and re.search(r"\d", seg):
        return True
    if _PREFIXED.match(seg) and re.search(r"\d", seg) and not looks_like_words(seg):
        return True
    if len(seg) >= 16 and re.match(r"^[A-Za-z0-9_\-.~]+$", seg) and re.search(r"\d", seg) and re.search(r"[A-Za-z]", seg) \
            and not looks_like_words(seg):
        return True
    if re.match(r"^[a-z0-9]+(-[a-z0-9]+)+-\d{3,}$", seg, re.I):
        return True
    return False


def template_path(path):
    segs, out, prev = path.split("/"), [], None
    for s in segs:
        out.append("{id}" if s and is_value_segment(s, prev) else s)
        prev = s or prev
    return "/".join(out) or "/"


# ---------------------------------------------------------------- secretos
SECRET_NAME = re.compile(r"pass|clave|contrase|pwd|secret|\bpin\b", re.I)
USER_NAME = re.compile(r"user|usuario|login|email|correo|mail|\brut\b|\brun\b|dni|cuenta|account|nombre_?usuario|username", re.I)
SECRET_MARK, USER_MARK = "<secreto>", "<usuario>"


def mask_secrets(obj, secret_values=(), user_values=()):
    """Reemplaza contraseñas (por nombre de campo o por valor conocido) para que nunca queden en los artefactos."""
    sv = {v for v in secret_values if v}
    uv = {v for v in user_values if v}
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            if isinstance(v, (dict, list)):
                out[k] = mask_secrets(v, sv, uv)
            elif SECRET_NAME.search(str(k)) and v not in (None, ""):
                out[k] = SECRET_MARK
            elif isinstance(v, str) and v in sv:
                out[k] = SECRET_MARK
            elif isinstance(v, str) and v in uv:
                out[k] = USER_MARK
            else:
                out[k] = v
        return out
    if isinstance(obj, list):
        return [mask_secrets(x, sv, uv) for x in obj]
    return obj


# ---------------------------------------------------------------- formularios HTML
class _FormParser(HTMLParser):
    """Lee controles de formulario con su tipo, valor, opciones y etiqueta visible (label for, placeholder,
    aria-label o el texto que está justo antes, como en las tablas de los portales viejos)."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.controls, self.labels, self.forms = [], {}, []
        self._text, self._label_for, self._label_txt = "", None, ""
        self._select, self._option, self._textarea = None, None, None
        self._form = None

    def handle_starttag(self, tag, attrs):
        a = {k.lower(): (v if v is not None else "") for k, v in attrs}
        if tag == "form":
            self._form = {"action": a.get("action", ""), "method": (a.get("method") or "GET").upper(), "id": a.get("id") or a.get("name") or ""}
            self.forms.append(self._form)
        elif tag == "label":
            self._label_for, self._label_txt = a.get("for"), ""
        elif tag in ("input", "button") and a.get("name"):
            t = (a.get("type") or ("submit" if tag == "button" else "text")).lower()
            self.controls.append({"tag": tag, "type": t, "name": a["name"], "id": a.get("id", ""), "value": a.get("value", ""),
                                  "checked": "checked" in a, "hint": a.get("placeholder") or a.get("aria-label") or a.get("title") or "",
                                  "prev_text": self._text[-80:], "form": self._form["id"] if self._form else None,
                                  "onclick": a.get("onclick", "")})
            self._text = ""
        elif tag == "select" and a.get("name"):
            self._select = {"tag": "select", "type": "select", "name": a["name"], "id": a.get("id", ""), "value": None, "options": [],
                            "hint": a.get("aria-label") or a.get("title") or "", "prev_text": self._text[-80:],
                            "form": self._form["id"] if self._form else None, "onchange": a.get("onchange", "")}
            self.controls.append(self._select)
            self._text = ""
        elif tag == "option" and self._select is not None:
            self._option = {"value": a.get("value"), "label": "", "selected": "selected" in a}
            self._select["options"].append(self._option)
        elif tag == "textarea" and a.get("name"):
            self._textarea = {"tag": "textarea", "type": "textarea", "name": a["name"], "id": a.get("id", ""), "value": "",
                              "hint": a.get("placeholder") or "", "prev_text": self._text[-80:],
                              "form": self._form["id"] if self._form else None}
            self.controls.append(self._textarea)
            self._text = ""
        elif tag in ("tr", "td", "th", "table", "div", "p", "br", "li", "fieldset", "h1", "h2", "h3", "h4", "h5", "h6", "form", "ul"):
            self._text += "\n"

    def handle_endtag(self, tag):
        if tag == "label":
            if self._label_for:
                self.labels[self._label_for] = self._label_txt.strip()
            self._label_for = None
        elif tag == "select" and self._select is not None:
            opts = self._select["options"]
            for o in opts:
                if o["value"] is None:
                    o["value"] = o["label"].strip()
                o["label"] = re.sub(r"\s+", " ", o["label"]).strip()
            sel = next((o for o in opts if o["selected"]), opts[0] if opts else None)
            self._select["value"] = sel["value"] if sel else ""
            self._select = None
        elif tag == "option":
            self._option = None
        elif tag == "textarea":
            self._textarea = None
        elif tag == "form":
            self._form = None

    def handle_data(self, data):
        if self._option is not None:
            self._option["label"] += data
        elif self._textarea is not None:
            self._textarea["value"] += data
        else:
            self._text = (self._text + data)[-200:]
            if self._label_for is not None:
                self._label_txt += data


def parse_controls(html):
    """Lista de controles de formulario del HTML, con su etiqueta visible ya resuelta."""
    p = _FormParser()
    try:
        p.feed(html or "")
        p.close()
    except Exception:
        pass
    for c in p.controls:
        lbl = p.labels.get(c.get("id") or "\0") or c.get("hint") or ""
        if not lbl and c["type"] not in ("hidden", "submit", "button", "image", "reset"):
            lines = [x.strip(" :*\t") for x in (c.get("prev_text") or "").split("\n") if x.strip(" :*\t")]
            lbl = lines[-1][-40:] if lines else ""
        c["label"] = re.sub(r"\s+", " ", lbl).strip(" :*")
    return p.controls


def form_state(html):
    """Lo que el navegador mandaría por defecto: valores de inputs (ocultos y visibles), opción elegida
    de cada select, checkboxes marcados y textareas. {name: value}"""
    st = {}
    for c in parse_controls(html):
        t = c["type"]
        if t in ("submit", "button", "image", "reset", "file"):
            continue
        if t in ("checkbox", "radio"):
            if c.get("checked"):
                st[c["name"]] = c["value"] or "on"
            continue
        st[c["name"]] = c.get("value") or ""   # si se repite (respuestas parciales sumadas), gana la última
    return st


# ---------------------------------------------------------------- valores frescos en cualquier respuesta
def _esc(s):
    return re.escape(s)


def fresh_value(field, text):
    """Busca el valor actual de un campo en una respuesta, sea HTML completo, respuesta parcial XML (JSF),
    delta separado por barras (UpdatePanel) o JSON. Si aparece varias veces gana la última (la más nueva).
    Universal: no sabe de frameworks, solo de formatos."""
    if not text or not field:
        return None
    f = _esc(field)
    best = None   # (posición, valor)
    for m in re.finditer(r"<input\b[^>]*\bname=[\"']" + f + r"[\"'][^>]*>", text, re.I):
        v = re.search(r"\bvalue=[\"']([^\"']*)[\"']", m.group(0), re.I)
        best = (m.start(), _unescape(v.group(1)) if v else "")
    for m in re.finditer(r"<update\s+id=[\"'][^\"']*" + f + r"[^\"']*[\"']>\s*<!\[CDATA\[(.*?)\]\]>", text, re.S):
        if "<" not in m.group(1) and (best is None or m.start() > best[0]):
            best = (m.start(), m.group(1))
    for m in re.finditer(r"\|" + f + r"\|([^|]*)\|", text):
        if best is None or m.start() > best[0]:
            best = (m.start(), m.group(1))
    if best is None:
        m = re.search(r"[\"']" + f + r"[\"']\s*:\s*[\"']([^\"']*)[\"']", text)
        if m:
            best = (m.start(), m.group(1))
    return best[1] if best else None


def _unescape(s):
    import html as _h
    return _h.unescape(s)


def partial_fragments(text):
    """Fragmentos HTML de respuestas parciales (CDATA de <update>, deltas) para leer sus formularios."""
    frags = re.findall(r"<!\[CDATA\[(.*?)\]\]>", text or "", re.S)
    return "\n".join(frags)


# ---------------------------------------------------------------- contexto que deja cada respuesta
def leaf_values(obj, prefix=""):
    if isinstance(obj, dict):
        for k, v in obj.items():
            yield from leaf_values(v, f"{prefix}.{k}" if prefix else k)
    elif isinstance(obj, list):
        for i, v in enumerate(obj[:30]):
            yield from leaf_values(v, f"{prefix}[{i}]")
    elif obj is not None:
        yield prefix, str(obj)


def response_values(text, mime, headers):
    """Pares (ruta, valor) que una respuesta deja disponibles para requests siguientes.
    Los nombres de ruta son los mismos en mapper.py (para encontrar dependencias) y en dadi_run.py (para resolverlas)."""
    out = []
    t = text or ""
    js = None
    if t.strip()[:1] in ("{", "["):
        try:
            js = json.loads(t)
        except Exception:
            js = None
    if js is not None:
        out += [(p, v) for p, v in leaf_values(js)]
    if t.lstrip().startswith("<") or "html" in (mime or "") or "xml" in (mime or ""):
        for m in re.finditer(r"<input\b[^>]*>", t, re.I):
            n = re.search(r"\bname=[\"']([^\"']+)", m.group(0))
            v = re.search(r"\bvalue=[\"']([^\"']*)", m.group(0))
            if n and v and v.group(1):
                out.append(("html.input." + n.group(1), _unescape(v.group(1))))
        for m in re.finditer(r"<update\s+id=[\"']([^\"']+)[\"']>\s*<!\[CDATA\[(.*?)\]\]>", t, re.S):
            if len(m.group(2)) <= 4000 and "<" not in m.group(2):
                out.append(("xml.update." + m.group(1), m.group(2)))
        for m in re.finditer(r"[?&]([A-Za-z_][\w.-]*)=([^&\"'<>\s#]{1,80})", t):
            out.append(("html.link." + m.group(1), _unescape(m.group(2))))
    for m in re.finditer(r"\|hiddenField\|([^|]+)\|([^|]*)\|", t):
        out.append(("delta." + m.group(1), m.group(2)))
    for name, value in headers or []:
        hn = name.lower()
        if hn == "set-cookie":
            out.append(("set-cookie", value.split(";")[0].split("=", 1)[-1]))
        elif hn == "location":
            sp = urlsplit(value)
            out += [("location." + k, v) for k, v in parse_qsl(sp.query)]
            out += [("location.path", s) for s in sp.path.split("/") if s and is_value_segment(s)]
    return out


def is_login_page(text):
    """Una página con un campo de contraseña es la de login (universal)."""
    return bool(re.search(r"<input\b[^>]*type=[\"']?password", text or "", re.I))


# ---------------------------------------------------------------- resumen legible de una respuesta
def html_tables(html, max_rows=50):
    """Tablas HTML como listas de registros {encabezado: valor}."""
    tables = []
    for tm in re.finditer(r"<table\b.*?</table>", html or "", re.S | re.I):
        if re.search(r"<(input|select|textarea)\b", tm.group(0), re.I):
            continue   # una tabla de formulario no es un dato
        rows = []
        for rm in re.finditer(r"<tr\b.*?</tr>", tm.group(0), re.S | re.I):
            cells = [re.sub(r"\s+", " ", _unescape(re.sub(r"<[^>]+>", " ", c))).strip()
                     for c in re.findall(r"<t[hd]\b[^>]*>(.*?)</t[hd]>", rm.group(0), re.S | re.I)]
            if cells and any(cells):
                rows.append(cells)
        if len(rows) >= 2 and len(rows[0]) >= 2:
            head = [h or f"col{i+1}" for i, h in enumerate(rows[0])]
            recs = [dict(zip(head, r)) for r in rows[1:max_rows + 1] if len(r) == len(head)]
            if recs:
                tables.append(recs)
        elif rows:
            tables.append([{"col1": r[0], **{f"col{i+1}": x for i, x in enumerate(r[1:], 1)}} for r in rows[:max_rows]])
    return tables


MSG_HINT = re.compile(r"(msg|mensaje|message|alert|aviso|error|exito|success|info|notice|warning|lbl[A-Z]?\w*(Mensaje|Msg|Error|Resultado))", re.I)


def html_messages(html):
    """Mensajes al usuario: elementos con id o class que indican mensaje, alerta o error."""
    out = []
    for m in re.finditer(r"<(span|div|p|li|label|td)\b([^>]*)>(.*?)</\1>", html or "", re.S | re.I):
        attrs = m.group(2)
        ident = " ".join(re.findall(r"\b(?:id|class|role)=[\"']([^\"']+)", attrs))
        if ident and MSG_HINT.search(ident):
            txt = re.sub(r"\s+", " ", _unescape(re.sub(r"<[^>]+>", " ", m.group(3)))).strip()
            if txt and txt not in out and len(txt) < 300:
                out.append(txt)
    return out[:10]


def summarize(status, url, mime, text, headers=None, raw=b""):
    """Lo que ve el agente: JSON tal cual; HTML como título, mensajes, tablas, campos y texto; archivos como metadatos."""
    hdr = {k.lower(): v for k, v in (headers or [])}
    disp = hdr.get("content-disposition", "")
    if "attachment" in disp or re.search(r"pdf|excel|spreadsheet|msword|officedocument|octet-stream|zip", mime or ""):
        import base64
        fn = re.search(r"filename\*?=(?:UTF-8'')?\"?([^\";]+)", disp)
        out = {"status": status, "url": url, "archivo": fn.group(1) if fn else None, "mime": mime, "bytes": len(raw or b"")}
        if raw and len(raw) <= 300_000:
            out["base64"] = base64.b64encode(raw).decode()
        if re.search(r"csv|text/", mime or "") and text:
            out["texto"] = text[:4000]
        return out
    t = text or ""
    if t.strip()[:1] in ("{", "["):
        try:
            return {"status": status, "url": url, "json": json.loads(t)}
        except Exception:
            pass
    if t.lstrip().startswith("<?xml") and "partial-response" in t:
        t = partial_fragments(t)
    if "<" in t:
        title = re.search(r"<title>(.*?)</title>", t, re.I | re.S)
        body = re.sub(r"<(script|style|noscript)\b.*?</\1>", " ", t, flags=re.S | re.I)
        visible = re.sub(r"\s+", " ", _unescape(re.sub(r"<[^>]+>", " ", body))).strip()
        campos = {c["label"] or c["name"]: c.get("value") for c in parse_controls(t)
                  if c["type"] not in ("hidden", "submit", "button", "image", "reset", "password") and (c.get("value") or c["type"] == "select")}
        links = []
        for m in re.finditer(r"<a\b[^>]*href=[\"']([^\"'#]+)[\"'][^>]*>(.*?)</a>", t, re.S | re.I):
            txt = re.sub(r"\s+", " ", _unescape(re.sub(r"<[^>]+>", " ", m.group(2)))).strip()
            if txt and not m.group(1).startswith(("javascript:", "mailto:")):
                links.append({"texto": txt[:60], "href": _unescape(m.group(1))})
        return {"status": status, "url": url, "titulo": re.sub(r"\s+", " ", title.group(1)).strip() if title else None,
                "mensajes": html_messages(t), "tablas": html_tables(t), "campos": campos, "links": links[:25], "texto": visible[:2500]}
    return {"status": status, "url": url, "texto": t[:3000]}
