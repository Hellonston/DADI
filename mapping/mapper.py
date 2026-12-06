#!/usr/bin/env python3
"""DADI mapping generalista: HAR (+ log de acciones opcional) + descripción del trabajo -> acciones de negocio.

Principio: el código solo tiene reglas universales (válidas para cualquier sitio y stack, en universal.py).
Todo lo que depende del sitio lo decide la Decisions API (Jev) a partir del HAR y de la tarea.

  1. Reglas universales: fuera estáticos, trackers y telemetría (lista de har2sdk), preflight, 304, polling.
  2. Cada request que queda se describe en forma compacta (método, URL con ids genéricos, body con tokens
     opacos recortados, respuesta resumida, acción UI si hay log).
  3. Jev responde por request: rol, si es crítica, verbo real (crear/leer/actualizar/borrar/auth) y a cuál
     acción de negocio de la tarea corresponde. Sin key, una línea base universal (para comparar).
  4. Clausura de dependencias: si una request crítica usa un valor que salió de otra respuesta (token, id,
     ViewState, input oculto, cookie), esa otra también es crítica.
  5. Campos: cada campo de cada paso se clasifica con reglas universales: parámetro (lo escribe la persona),
     estado de página (oculto, se toma fresco de la página), dependencia (sale de una respuesta anterior),
     sesión, botón, constante, timestamp o secreto. Si el HAR trae dos pasadas con inputs distintos
     (capture.js --repeat=2), la variación entre pasadas manda.
  6. Agrupa en acciones de negocio con sus pasos en orden, calcula % de uso y el login, y escribe
     mapping.json, integration_definition.json y replay.json (para dadi-run).

Uso:
  python3 mapper.py capture/ --task-file tarea.md --actions "crear guía,anular guía,..."
  OPENROUTER_API_KEY=... activa Jev. DADI_JEV_MODEL (default typesafe/jev-latest).
Solo librería estándar. Las contraseñas nunca quedan en los artefactos (DADI_PASS o por nombre de campo).
"""
import argparse, base64, json, os, re, sys, urllib.request
from collections import OrderedDict, Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlsplit, parse_qsl

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import universal as U  # noqa: E402

OPAQUE = 60  # valores más largos que esto se consideran tokens opacos

ROLES = OrderedDict([
    ("business_write", "Cambia datos de negocio: crea, modifica, borra, envía, adjunta, aprueba o anula algo."),
    ("business_read", "Trae datos de negocio que la persona necesita: búsqueda, listado, detalle, descarga, reporte."),
    ("auth", "Inicio o cierre de sesión, tokens, refresco de sesión."),
    ("form_page", "Carga una pantalla o formulario cuyo contenido (tokens, campos ocultos, ids) se necesita para el paso siguiente."),
    ("ui_support", "Ayuda de la interfaz: combos dependientes, autocompletar de UI, menús, abrir modales, traducciones, paginación visual."),
    ("noise", "Telemetría, keepalive, polling, contadores, recursos, o nada útil para automatizar."),
])
VERBS = OrderedDict([
    ("create", "Crea un registro nuevo."), ("read", "Solo consulta o descarga datos."),
    ("update", "Modifica un registro existente, incluido cambio de estado."), ("delete", "Elimina o anula un registro."),
    ("auth", "Sesión."), ("none", "No es una operación de negocio."),
])
# Verbos de la lista de acciones que da la persona (lenguaje, no sitio). Solo los usa la línea base sin Jev.
ACTION_VERBS = [
    ("auth", r"iniciar sesi|cerrar sesi|log ?in|log ?out|ingresar al sistema|salir del sistema"),
    ("read", r"^(buscar|ver|consultar|listar|exportar|imprimir|descargar|revisar|obtener|validar|search|get|list|view|export|print|download|find)\b"),
    ("create", r"^(crear|agregar|ingresar|registrar|reservar|agendar|emitir|adjuntar|subir|nuevo|nueva|generar|create|add|new|book|upload)\b"),
    ("update", r"^(editar|cambiar|modificar|actualizar|aprobar|asignar|reagendar|confirmar|update|edit|change|approve|assign)\b"),
    ("delete", r"^(eliminar|anular|borrar|cancelar|rechazar|quitar|delete|remove|cancel|void|reject)\b"),
]


def action_verb(name):
    for verb, rx in ACTION_VERBS:
        if re.search(rx, (name or "").strip().lower()):
            return verb
    return None


# ---------------------------------------------------------------- carga
def load(capture_dir):
    """Todos los .har de la carpeta (una o varias pasadas) y sus logs de acciones."""
    names = sorted(os.listdir(capture_dir))
    hars = [f for f in names if f.endswith(".har")]
    if "network.har" in hars:
        hars.remove("network.har")
        hars.insert(0, "network.har")
    entries, actions = [], []
    for run, hn in enumerate(hars):
        har = json.load(open(os.path.join(capture_dir, hn), encoding="utf-8"))
        es = har["log"]["entries"]
        for n, e in enumerate(es):
            e["_idx"] = n if run == 0 else 100000 * run + n
            e["_run"] = run
        es.sort(key=lambda e: e["startedDateTime"])
        entries += es
        stem = hn[:-4].replace("network", "")
        ap = os.path.join(capture_dir, f"actions{stem}.jsonl")
        if os.path.exists(ap):
            actions += [dict(json.loads(l), _run=run) for l in open(ap, encoding="utf-8") if l.strip()]
    return entries, actions


def iso_ms(s):
    from datetime import datetime
    return int(datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp() * 1000)


def body_text(content):
    t = (content or {}).get("text") or ""
    if (content or {}).get("encoding") == "base64":
        try:
            raw = base64.b64decode(t)
            return raw.decode("utf-8", "replace"), raw
        except Exception:
            return "", b""
    return t, t.encode("utf-8", "replace")


def site_of(host):
    h = (host or "").split(":")[0]
    if re.match(r"^[\d.]+$", h) or h == "localhost":
        return host or ""
    return ".".join(h.split(".")[-2:])


def universal_filter(entries, site_host):
    kept, dropped = [], Counter()
    for e in entries:
        req, res = e["request"], e["response"]
        url, method = req["url"], req["method"].upper()
        sp = urlsplit(url)
        mime = (res.get("content") or {}).get("mimeType", "")
        rtxt = (res.get("content") or {}).get("text") or ""
        rj = None
        if rtxt.strip()[:1] in ("{", "[") and len(rtxt) < 200000:
            try:
                rj = json.loads(rtxt)
            except Exception:
                rj = None
        if not url.startswith("http"):
            dropped["no_http"] += 1
        elif method == "OPTIONS":
            dropped["preflight"] += 1
        elif U.is_tracker_host(sp.netloc):
            dropped["tracker"] += 1
        elif U.first_party_telemetry(method, sp.netloc, sp.path, sp.query, res.get("status"), rtxt, rj):
            dropped["telemetria"] += 1
        elif method in ("GET", "HEAD") and (U.STATIC_EXT.search(sp.path) or U.STATIC_MIME.search(mime)):
            dropped["estatico"] += 1
        elif site_host and site_of(sp.netloc) != site_of(site_host) and site_of(sp.hostname) != site_of(site_host):
            dropped["tercero"] += 1
        elif res.get("status") in (0, -1):
            dropped["fallida"] += 1
        elif method == "GET" and res.get("status") in (204, 304):
            dropped["sin_contenido"] += 1
        else:
            kept.append(e)
    return kept, dict(dropped)


def parse_body(req):
    pd = req.get("postData") or {}
    txt, mime = pd.get("text") or "", pd.get("mimeType", "")
    if "json" in mime or txt.strip().startswith(("{", "[")):
        try:
            return "json", json.loads(txt)
        except Exception:
            pass
    if "multipart/form-data" in mime:
        fields = dict(re.findall(r'name="([^"]+)"\r?\n\r?\n([^\r\n]*)', txt))
        files = re.findall(r'filename="([^"]+)"', txt)
        if files:
            fields["<archivo>"] = ", ".join(files)
        return "multipart", fields
    if "x-www-form-urlencoded" in mime or (txt and "=" in txt and "\n" not in txt and " " not in txt):
        return "form", dict(parse_qsl(txt, keep_blank_values=True))
    if pd.get("params"):
        return "form", {p["name"]: p.get("value", "") for p in pd["params"]}
    return ("raw", txt[:2000]) if txt else (None, None)


def redact(obj, depth=0):
    """Body legible para Jev y para el reporte: recorta tokens opacos, limita tamaño."""
    if depth > 4:
        return "…"
    if isinstance(obj, dict):
        return {k: redact(v, depth + 1) for k, v in list(obj.items())[:40]}
    if isinstance(obj, list):
        return [redact(x, depth + 1) for x in obj[:3]]
    if isinstance(obj, str) and len(obj) > OPAQUE:
        return f"<token opaco {len(obj)} chars>"
    return obj


def summarize_response(c):
    if c["res_json"] is not None:
        return json.dumps(redact(c["res_json"]), ensure_ascii=False)[:700]
    t = c["res_text"]
    if "html" in c["res_mime"] or "xml" in c["res_mime"]:
        title = re.search(r"<title>(.*?)</title>", t, re.I | re.S)
        visible = re.sub(r"<[^>]+>", " ", re.sub(r"<input[^>]*type=[\"']?hidden[^>]*>", "", t, flags=re.I))
        visible = re.sub(r"\s+", " ", re.sub(r"<!\[CDATA\[|\]\]>", " ", visible)).strip()
        hidden = re.findall(r"<input[^>]*type=[\"']?hidden[^>]*name=[\"']([^\"']+)", t, re.I)
        return json.dumps({"titulo": title.group(1).strip() if title else None, "texto_visible": visible[:400],
                           "inputs_ocultos": hidden[:10]}, ensure_ascii=False)
    extra = {k: c["res_hdr"][k] for k in ("location", "content-disposition") if k in c["res_hdr"]}
    return json.dumps({"mime": c["res_mime"], **extra, "texto": re.sub(r"<[^>]+>", " ", t)[:300]}, ensure_ascii=False)


# ---------------------------------------------------------------- correlación con log de acciones (opcional)
def correlate(t_ms, run, actions, window_ms):
    """La intención vigente (hasta la siguiente) manda; si no hay, el último click/submit dentro de la ventana."""
    it, best = None, None
    for a in actions:
        if a.get("_run", 0) != run:
            continue
        if a["t"] > t_ms + 150:
            break
        if a["kind"] == "intent":
            it = a
        elif a["kind"] in ("click", "submit", "navigate", "start") and t_ms - a["t"] <= window_ms:
            best = a
    return it or best


def action_label(a):
    if not a:
        return None
    if a["kind"] == "intent":
        return f"intención: {a['intent']}"
    if a["kind"] in ("navigate", "start"):
        return f"navegación a {urlsplit(a['page']).path}"
    el = a.get("el", {})
    txt = el.get("text") or el.get("field_label") or el.get("name") or el.get("id") or el.get("tag")
    return f"{a['kind']} en {el.get('tag')} \"{txt}\""


# ---------------------------------------------------------------- dependencias (universal)
TOKEN_HEADER = re.compile(r"token|csrf|xsrf|authorization|api-key|apikey", re.I)


def request_values(c):
    sp = urlsplit(c["url"])
    vals = [("path", s) for s in sp.path.split("/") if s and U.is_value_segment(s)]
    vals += [("query." + k, v) for k, v in parse_qsl(sp.query)]
    if isinstance(c["req_body"], (dict, list)):
        vals += [("body." + p, v) for p, v in U.leaf_values(c["req_body"])]
    for h, v in c["req_headers"].items():
        if TOKEN_HEADER.search(h):
            vals.append(("header." + h, re.sub(r"^(Bearer|Token|Basic)\s+", "", v)))
    return vals


def find_dependencies(calls):
    seen = []
    for i, c in enumerate(calls):
        deps = []
        for field, v in request_values(c):
            if len(v) < 4 or v.lower() in ("true", "false", "null", "none") or v in (U.SECRET_MARK, U.USER_MARK):
                continue
            for j, rpath, rv in reversed(seen):
                if rv == v:
                    deps.append({"field": field, "from_call": j, "from_response_path": rpath})
                    break
        c["depends_on"] = deps
        seen += [(i, p, v) for p, v in U.response_values(c["res_text"], c["res_mime"], c["res_headers"])]
    return calls


# ---------------------------------------------------------------- decisión: Jev o línea base universal
def words(t):
    return {w for w in re.findall(r"[a-záéíóúñ]{4,}", (t or "").lower())}


def guess_action(text, business_actions):
    best, score = None, 0
    tw = words(text)
    for b in business_actions:
        sc = len(words(b) & tw)
        if sc > score:
            best, score = b, sc
    return best


def baseline(c, business_actions):
    """Solo reglas universales de HTTP. Es la línea base contra la que se compara Jev."""
    m, path = c["method"], urlsplit(c["url"]).path.lower()
    if c["polling"]:
        role, verb = "noise", "none"
    elif re.search(r"login|logout|signin|signout|auth|session|token|ingreso|salir", path) or c["sends_secret"]:
        role, verb = "auth", "auth"
    elif m == "DELETE":
        role, verb = "business_write", "delete"
    elif m in ("PUT", "PATCH"):
        role, verb = "business_write", "update"
    elif m == "POST":
        role, verb = "business_write", "create"
    elif c["res_json"] is not None or "attachment" in c["res_hdr"].get("content-disposition", "") or \
            re.search(r"pdf|excel|spreadsheet|csv|msword|officedocument|octet-stream", c["res_mime"]):
        role, verb = "business_read", "read"
    elif "html" in c["res_mime"] and urlsplit(c["url"]).query:
        role, verb = "business_read", "read"
    elif "html" in c["res_mime"]:
        role, verb = "form_page", "read"
    else:
        role, verb = "noise", "none"
    text = " ".join(filter(None, [c["ui_action"], c["url"], json.dumps(c["req_body"], ensure_ascii=False) if c["req_body"] else ""]))
    act = guess_action(text, business_actions)
    av = action_verb(act)
    if av and role in ("business_write", "business_read") and m == "POST":
        verb = av if av != "auth" else verb   # un POST no dice qué hace: el nombre de la acción de la persona sí
        role = "business_read" if av == "read" else role
    crit = {"business_write": 0.85, "business_read": 0.7, "auth": 0.8, "form_page": 0.3, "ui_support": 0.2, "noise": 0.05}[role]
    return {"role": role, "critical": crit, "verb": verb, "business_action": act, "source": "baseline"}


def jev_state(c, task):
    sp = urlsplit(c["url"])
    return json.dumps({
        "trabajo_de_la_persona": task[:1500],
        "request": {"metodo": c["method"], "url": f"{sp.netloc}{U.template_path(sp.path)}", "query": dict(parse_qsl(sp.query)),
                    "headers_relevantes": {k: (v if len(v) < OPAQUE else "<opaco>") for k, v in c["req_headers"].items()
                                           if k in ("content-type", "accept") or k.startswith(("x-", "faces"))},
                    "body": redact(c["req_body"])},
        "respuesta": {"status": c["status"], "resumen": summarize_response(c)},
        "accion_ui_que_la_disparo": c["ui_action"],
        "request_anterior": c["prev"], "request_siguiente": c["next"],
    }, ensure_ascii=False)


def jev_body(c, task, business_actions, model):
    q = {
        "role": {"type": "choice", "instructions": "¿Qué rol cumple esta request HTTP dentro del trabajo de la persona?", "criteria": dict(ROLES)},
        "critical": {"type": "noul", "instructions": "¿Hay que reproducir esta request (o usar su respuesta) para que un agente haga el trabajo de la persona por HTTP, sin la interfaz?"},
        "verb": {"type": "choice", "instructions": "Sin importar el método HTTP, ¿qué operación real hace esta request sobre los datos?", "criteria": dict(VERBS)},
    }
    if business_actions:
        crit = {f"a{i}": a for i, a in enumerate(business_actions)}
        crit["none"] = "Ninguna acción de negocio."
        q["business_action"] = {"type": "choice", "instructions": "¿A qué acción de negocio de la persona pertenece esta request?", "criteria": crit}
    return {"model": model, "state": jev_state(c, task), "questions": q, "session_id": "dadi-mapping"}


def jev(c, task, business_actions, model, key):
    body = json.dumps(jev_body(c, task, business_actions, model)).encode()
    req = urllib.request.Request(os.environ.get("DADI_DECISIONS_URL", "https://openrouter.ai/api/alpha/decisions"), data=body,
                                 headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
    resp = json.load(urllib.request.urlopen(req, timeout=90))
    ans = resp.get("answers", {})
    out = baseline(c, business_actions)  # si Jev rechaza una pregunta, esa cae a la línea base
    out["source"] = "jev"
    out["cost"] = (resp.get("usage") or {}).get("cost")
    if ans.get("role", {}).get("type") == "choice":
        out["role"] = ans["role"]["choice"]
    if ans.get("critical", {}).get("type") == "noul":
        out["critical"] = ans["critical"]["noul"]
    if ans.get("verb", {}).get("type") == "choice":
        out["verb"] = ans["verb"]["choice"]
    b = ans.get("business_action", {})
    if b.get("type") == "choice":
        out["business_action"] = None if b["choice"] == "none" else business_actions[int(b["choice"][1:])]
    return out


# ---------------------------------------------------------------- campos: parámetro, estado de página, etc.
FRAMEWORK = re.compile(r"^(__|javax\.faces|jakarta\.faces|_csrf|csrf|_token|authenticity_token|struts|org\.apache)", re.I)
BUTTON_TYPES = ("submit", "button", "image", "reset")


def is_timestamp(k, v, t_ms):
    if k in ("_", "_t", "ts", "nocache", "cachebuster", "rnd", "rand"):
        return True
    if re.fullmatch(r"\d{13}", v or "") and abs(int(v) - t_ms) < 86400000:
        return True
    if re.fullmatch(r"\d{10}", v or "") and abs(int(v) * 1000 - t_ms) < 86400000:
        return True
    return False


def clean_field(name):
    """ctl00$cph$txtRutCliente -> txtRutCliente ; frmMain:txtRut -> txtRut ; items[0].sku -> sku"""
    base = re.split(r"[$:.]", name)[-1]
    base = re.sub(r"\[\d+\]", "", base)
    base = re.sub(r"_input$", "", base)
    return re.sub(r"[^A-Za-z0-9_]", "_", base) or "campo"


def slug(text, maxlen=40):
    import unicodedata
    t = unicodedata.normalize("NFKD", text or "").encode("ascii", "ignore").decode().lower()
    t = re.sub(r"\(.*?\)", "", t)
    t = re.sub(r"[^a-z0-9]+", "_", t).strip("_")
    return t[:maxlen].strip("_")


def classify_fields(c, ctrls, sig_values, op_call_ids, login_ids):
    """Para cada campo del paso: qué es y de dónde sale su valor al repetirlo. Reglas universales."""
    deps = {d["field"]: d for d in c["depends_on"]}
    by_name = {}
    for x in ctrls:
        by_name.setdefault(x["name"], x)
    out = OrderedDict()

    def dep_kind(field):
        d = deps.get(field)
        if not d:
            return None
        if d["from_call"] in login_ids:
            return "sesion"
        return "dependencia" if d["from_call"] in op_call_ids else "externa"

    if isinstance(c["req_body"], dict):
        for k, v in c["req_body"].items():
            sv = v if isinstance(v, (str, int, float, bool)) or v is None else json.dumps(v, ensure_ascii=False)
            ctrl = by_name.get(k)
            vals = sig_values.get(("body", k), [])
            varies = len(set(map(str, vals))) > 1
            dk = dep_kind("body." + k)
            info = {"campo": k, "donde": "body", "muestra": sv, "valores": list(dict.fromkeys(map(str, vals)))[:5]}
            if v == U.SECRET_MARK:
                info["tipo"] = "secreto"
            elif v == U.USER_MARK:
                info["tipo"] = "usuario"
            elif ctrl is not None and ctrl["type"] in BUTTON_TYPES:
                info["tipo"] = "boton"
            elif ctrl is not None and ctrl["type"] == "hidden":
                default = ctrl.get("value") or ""
                if str(sv) == default or (isinstance(sv, str) and len(sv) > OPAQUE):
                    info["tipo"] = "estado_pagina"
                elif varies and not dk:
                    info["tipo"] = "parametro"
                else:
                    info["tipo"] = "constante"   # lo pone el JS al hacer click (p. ej. el control que hizo postback)
            elif ctrl is not None:
                default = ctrl.get("value") or ""
                touched = str(sv) != default   # se compara con el valor que traía la página: si no lo cambió, no es input
                info.update({"tipo": "parametro" if touched else "estado_pagina", "label": ctrl.get("label") or "",
                             "control": ctrl["type"], "default": default})
                if ctrl["type"] == "select":
                    info["opciones"] = [{"valor": o["value"], "texto": o["label"]} for o in ctrl.get("options", [])][:100]
                if ctrl["type"] in ("checkbox", "radio"):
                    info["tipo"] = "parametro" if varies else "constante"
            elif dk in ("dependencia", "sesion"):
                info["tipo"] = dk
                info["desde"] = deps["body." + k]["from_response_path"]
            elif isinstance(sv, str) and (len(sv) > OPAQUE or FRAMEWORK.search(k)):
                info["tipo"] = "estado_pagina" if dk == "externa" or len(sv) > OPAQUE else "constante"
            elif dk == "externa":
                info["tipo"] = "parametro"
                info["origen"] = "respuesta_anterior"
            elif k == "<archivo>":
                info["tipo"] = "archivo"
            elif varies or not vals or len(vals) == 1:
                info["tipo"] = "parametro" if not (isinstance(sv, str) and sv == k) else "constante"
            else:
                info["tipo"] = "constante"
            if info["tipo"] in ("dependencia", "sesion") and "desde" not in info:
                info["desde"] = deps["body." + k]["from_response_path"]
            if info["tipo"] == "parametro" and "label" not in info:
                info["label"] = ""
            out["body." + k] = info
    elif c["req_body"] is not None:
        out["body"] = {"campo": "body", "donde": "raw", "tipo": "constante", "muestra": c["req_body"]}

    for k, v in parse_qsl(urlsplit(c["url"]).query, keep_blank_values=True):
        dk = dep_kind("query." + k)
        vals = sig_values.get(("query", k), [])
        info = {"campo": k, "donde": "query", "muestra": v, "valores": list(dict.fromkeys(vals))[:5]}
        if is_timestamp(k, v, c["t"]):
            info["tipo"] = "timestamp"
        elif dk in ("dependencia", "sesion"):
            info.update({"tipo": dk, "desde": deps["query." + k]["from_response_path"]})
        elif len(set(vals)) <= 1 and len(vals) > 1 and not dk:
            info["tipo"] = "constante"
        else:
            info["tipo"] = "parametro"
            info["label"] = ""
            if dk == "externa":
                info["origen"] = "respuesta_anterior"
        out["query." + k] = info

    segs = urlsplit(c["url"]).path.split("/")
    for i, s in enumerate(segs):
        if s and U.is_value_segment(s, segs[i - 1] if i else None):
            dk = dep_kind("path")
            prev = re.sub(r"s$", "", segs[i - 1]) if i else "id"
            info = {"campo": f"{prev or 'id'}_id", "donde": "path", "posicion": i, "muestra": s,
                    "tipo": dk if dk in ("dependencia", "sesion") else "parametro", "label": ""}
            if dk in ("dependencia", "sesion"):
                info["desde"] = deps["path"]["from_response_path"]
            out[f"path.{i}"] = info

    for h, v in c["req_headers"].items():
        if TOKEN_HEADER.search(h):
            dk = dep_kind("header." + h)
            out["header." + h] = {"campo": h, "donde": "header", "muestra": "<opaco>" if len(v) > 12 else v,
                                  "prefijo": (re.match(r"^(Bearer|Token|Basic)\s+", v) or [""])[0],
                                  "tipo": dk if dk in ("dependencia", "sesion") else "constante",
                                  **({"desde": deps["header." + h]["from_response_path"]} if dk in ("dependencia", "sesion") else {})}
    for f in out.values():   # los valores opacos largos no se guardan: el runner los toma frescos
        if isinstance(f.get("muestra"), str) and len(f["muestra"]) > 200:
            f["muestra"] = f"<opaco {len(f['muestra'])}>"
        if f.get("tipo") != "parametro" or any(len(str(x)) > 200 for x in f.get("valores") or []):
            f.pop("valores", None)
    return out


# ---------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("capture_dir")
    ap.add_argument("--task", default="")
    ap.add_argument("--task-file")
    ap.add_argument("--actions", default="", help="acciones de negocio separadas por coma")
    ap.add_argument("--site", default="")
    ap.add_argument("--window-ms", type=int, default=3000)
    ap.add_argument("--min-critical", type=float, default=0.5)
    ap.add_argument("--no-jev", action="store_true")
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--quiet", action="store_true")
    ap.add_argument("--dump-jev", help="escribe aquí (jsonl) el body exacto que se enviaría a Jev por cada request")
    a = ap.parse_args()
    task = open(a.task_file, encoding="utf-8").read() if a.task_file else a.task
    biz = [x.strip() for x in a.actions.split(",") if x.strip()]
    if not biz and task:   # la lista de acciones puede venir al final de la tarea
        m = re.search(r"acciones de negocio\**\s*(?:\([^)]*\))?\s*:?\**\s*:?\s*\n?(.+)", task, re.I)
        if m:
            biz = [x.strip(" .*") for x in m.group(1).split(",") if x.strip(" .*")]

    entries, actions = load(a.capture_dir)
    site = a.site or next((urlsplit(x["page"]).netloc for x in actions if x.get("page", "").startswith("http")), None) \
        or urlsplit(entries[0]["request"]["url"]).netloc
    kept, dropped = universal_filter(entries, site)
    secret_vals = [os.environ.get("DADI_PASS", "")]
    user_vals = [os.environ.get("DADI_USER", "")]

    calls = []
    for e in kept:
        req, res = e["request"], e["response"]
        t = iso_ms(e["startedDateTime"])
        kind, b = parse_body(req)
        if isinstance(b, (dict, list)):
            b = U.mask_secrets(b, secret_vals, user_vals)
        rtxt, rraw = body_text(res.get("content"))
        try:
            rj = json.loads(rtxt) if rtxt.strip()[:1] in ("{", "[") else None
        except Exception:
            rj = None
        rh = [(h["name"], h["value"]) for h in res.get("headers", [])]
        sp = urlsplit(req["url"])
        qh = {h["name"].lower(): h["value"] for h in req.get("headers", []) if h["name"].lower() not in ("cookie", "user-agent")}
        calls.append({
            "t": t, "idx": e["_idx"], "run": e["_run"], "method": req["method"].upper(), "url": req["url"], "scheme": sp.scheme,
            "host": sp.netloc, "path": U.template_path(sp.path), "req_headers": qh, "referer": qh.get("referer"),
            "content_type": (req.get("postData") or {}).get("mimeType") or qh.get("content-type"),
            "req_kind": kind, "req_body": b, "status": res.get("status"), "res_headers": rh,
            "res_hdr": {k.lower(): v for k, v in rh}, "res_mime": (res.get("content") or {}).get("mimeType", ""),
            "res_json": rj, "res_text": rtxt, "res_size": len(rraw),
            "sends_secret": U.SECRET_MARK in json.dumps(b, ensure_ascii=False) if b else False,
            "ui_action": action_label(correlate(t, e["_run"], actions, a.window_ms)),
        })
    # polling (universal): misma request repetida a intervalos regulares, o un GET con solo cache-buster repetido
    groups = {}
    for c in calls:
        sig = json.dumps(redact(c["req_body"]), sort_keys=True, default=str) if c["req_body"] is not None else ""
        groups.setdefault((c["method"], c["host"], sig) if sig and sig != "{}" else (c["method"], c["host"], c["path"]), []).append(c)
    for key_, cs in groups.items():
        if all(re.search(r"<html|<!doctype", c["res_text"][:500], re.I) for c in cs):
            for c in cs:   # una página completa que se vuelve a abrir es navegación, no polling
                c["polling"] = False
            continue
        ts = [c["t"] for c in cs]
        gaps = [y - x for x, y in zip(ts, ts[1:])]
        regular = len(cs) >= 4 and (max(gaps) - min(gaps)) < 0.6 * (sum(gaps) / len(gaps)) + 500
        polling = regular or (len(cs) >= 4 and len(key_) == 3 and key_[2] not in (c["path"] for c in cs))
        busted = len(cs) >= 2 and all(c["method"] == "GET" and parse_qsl(urlsplit(c["url"]).query) and
                                      all(is_timestamp(k, v, c["t"]) for k, v in parse_qsl(urlsplit(c["url"]).query)) for c in cs)
        for c in cs:
            c["polling"] = polling or busted
    for i, c in enumerate(calls):
        c["prev"] = f"{calls[i-1]['method']} {urlsplit(calls[i-1]['url']).path}" if i else None
        c["next"] = f"{calls[i+1]['method']} {urlsplit(calls[i+1]['url']).path}" if i + 1 < len(calls) else None
    find_dependencies(calls)

    if a.dump_jev:
        with open(a.dump_jev, "w", encoding="utf-8") as f:
            for c in calls:
                f.write(json.dumps({"har_index": c["idx"], "body": jev_body(c, task, biz, "typesafe/jev-latest")}, ensure_ascii=False) + "\n")
    key = os.environ.get("OPENROUTER_API_KEY")
    model = os.environ.get("DADI_JEV_MODEL", "typesafe/jev-latest")

    def decide(c):
        if c["polling"] or not key or a.no_jev:
            return baseline(c, biz)
        try:
            return jev(c, task, biz, model, key)
        except Exception as ex:
            print(f"jev falló en #{c['idx']}, uso línea base: {ex}", file=sys.stderr)
            return baseline(c, biz)
    with ThreadPoolExecutor(a.workers) as pool:
        for c, d in zip(calls, pool.map(decide, calls)):
            c["decision"] = d
            c["critical"] = d["critical"] >= a.min_critical and d["role"] != "noise"

    # clausura de dependencias: lo que alimenta a una request crítica también es crítico
    changed = True
    while changed:
        changed = False
        for c in calls:
            if c["critical"]:
                for d in c["depends_on"]:
                    src = calls[d["from_call"]]
                    if not src["critical"]:
                        src["critical"] = changed = True
                        src["critical_reason"] = f"alimenta a #{c['idx']} {c['method']} {urlsplit(c['url']).path} ({d['field'][:40]})"
                        if not src["decision"]["business_action"]:
                            src["decision"]["business_action"] = c["decision"]["business_action"]

    out = build_mapping(calls, site, dropped, entries, kept, key and not a.no_jev)
    per_req = [{"index": c["idx"], "critical": c["critical"], "role": c["decision"]["role"], "verb": c["decision"]["verb"],
                "business_action": c["decision"]["business_action"], "p_critical": c["decision"]["critical"],
                "decided_by": c["decision"]["source"]} for c in calls]
    od = a.capture_dir
    json.dump(sorted(per_req, key=lambda r: r["index"]), open(os.path.join(od, "decisiones_por_request.json"), "w"), indent=1, ensure_ascii=False)
    fp = os.path.join(a.capture_dir, "forms.json")
    if os.path.exists(fp):  # del explorador: formularios de escritura vistos pero no enviados (modo seguro)
        out["formularios_sin_ejecutar"] = [f for f in json.load(open(fp, encoding="utf-8")) if not f.get("executed")]
    json.dump(out, open(os.path.join(od, "mapping.json"), "w"), indent=2, ensure_ascii=False)
    open(os.path.join(od, "report.md"), "w").write(report(out))
    if not a.quiet:
        print(report(out))
    # salida final: integration definition v2 del equipo (research-code-daniel/docs/03) + replay.json para dadi-run
    import importlib.util
    spec = importlib.util.spec_from_file_location("to_definition", os.path.join(os.path.dirname(os.path.abspath(__file__)), "to_definition.py"))
    td = importlib.util.module_from_spec(spec); spec.loader.exec_module(td)
    try:
        definition, replay = td.build(out)
        json.dump(definition, open(os.path.join(od, "integration_definition.json"), "w", encoding="utf-8"), indent=2, ensure_ascii=False)
        json.dump(replay, open(os.path.join(od, "replay.json"), "w", encoding="utf-8"), indent=2, ensure_ascii=False)
        print(f"integration_definition.json: {len(definition['operations'])} operations "
              f"({sum(o['effect'] == 'write' for o in definition['operations'].values())} write), probe={definition['probe']['operation']}")
    except SystemExit as ex:
        print(ex)


def page_for(calls, i):
    """La página (HTML) donde vivía el formulario de la request i: la última respuesta HTML de la misma ruta
    que el referer o que la propia request; si no, la última HTML. Universal."""
    c = calls[i]
    want = [urlsplit(c["referer"]).path] if c.get("referer") else []
    want.append(urlsplit(c["url"]).path)
    last_html = None
    for j in range(i - 1, -1, -1):
        p = calls[j]
        if p["status"] and 200 <= p["status"] < 300 and ("<form" in p["res_text"] or "<input" in p["res_text"]):
            if urlsplit(p["url"]).path in want:
                return j
            last_html = j if last_html is None else last_html
    return last_html


def build_mapping(calls, site, dropped, entries, kept, by_jev):
    # login: la request que manda la contraseña (universal)
    login_ids = {i for i, c in enumerate(calls) if c["sends_secret"]}
    # firmas de paso para comparar pasadas (mismo método, ruta y campos)
    def sig(c):
        bk = tuple(sorted(c["req_body"].keys())) if isinstance(c["req_body"], dict) else ()
        qk = tuple(sorted(k for k, _ in parse_qsl(urlsplit(c["url"]).query)))
        return (c["method"], c["host"], c["path"], bk, qk)
    sig_values = defaultdict(lambda: defaultdict(list))
    for c in calls:
        s = sig(c)
        if isinstance(c["req_body"], dict):
            for k, v in c["req_body"].items():
                sig_values[s][("body", k)].append(v if isinstance(v, (str, int, float, bool)) or v is None else json.dumps(v))
        for k, v in parse_qsl(urlsplit(c["url"]).query, keep_blank_values=True):
            sig_values[s][("query", k)].append(v)

    # instancias: pasos críticos consecutivos con la misma acción (sin login ni logout)
    instances = []
    for i, c in enumerate(calls):
        if not c["critical"] or i in login_ids or c["decision"]["role"] == "auth":
            continue
        name = c["decision"]["business_action"] or c["ui_action"] or f"{c['decision']['verb']} {c['path']}"
        if not instances or instances[-1]["action"] != name:
            instances.append({"action": name, "ids": []})
        instances[-1]["ids"].append(i)
    total = len(instances) or 1
    by_action = OrderedDict()
    for inst in instances:
        by_action.setdefault(inst["action"], []).append(inst)

    acciones = OrderedDict()
    for name, insts in by_action.items():
        seqs = Counter(tuple(sig(calls[i]) for i in inst["ids"]) for inst in insts)
        best_seq, _ = max(seqs.items(), key=lambda kv: (kv[1], len(kv[0])))
        canon = next(inst for inst in insts if tuple(sig(calls[i]) for i in inst["ids"]) == best_seq)
        ids = canon["ids"]
        # un GET que solo sigue la redirección del paso anterior no es un paso: lo hace el runner
        steps_ids = []
        for i in ids:
            c = calls[i]
            if steps_ids and c["method"] == "GET":
                p = calls[steps_ids[-1]]
                loc = p["res_hdr"].get("location")
                if p["status"] in (301, 302, 303, 307, 308) and loc and urlsplit(loc).path == urlsplit(c["url"]).path:
                    continue
            steps_ids.append(i)
        op_ids = set(steps_ids)
        pasos = []
        for i in steps_ids:
            c = calls[i]
            pj = page_for(calls, i) if c["method"] != "GET" else None
            ctrls = U.parse_controls(calls[pj]["res_text"] + "\n" + U.partial_fragments(calls[pj]["res_text"])) if pj is not None else []
            campos = classify_fields(c, ctrls, sig_values[sig(c)], op_ids, login_ids)
            needs_page = c["method"] != "GET" and any(f["tipo"] == "estado_pagina" for f in campos.values()) and \
                (pj is None or pj not in op_ids)
            page_url = None
            if needs_page:
                page_url = calls[pj]["url"] if pj is not None else (c["referer"] or c["url"])
            pasos.append({
                "har_index": c["idx"], "method": c["method"], "url": f"{c['scheme']}://{c['host']}{c['path']}", "url_grabada": c["url"],
                "query": [k for k, _ in parse_qsl(urlsplit(c["url"]).query)], "path_template": c["path"],
                "content_type": c["content_type"] if c["method"] != "GET" else None, "body_kind": c["req_kind"],
                "headers": {k: v for k, v in c["req_headers"].items()
                            if k in ("x-requested-with", "faces-request", "x-microsoftajax", "accept") or TOKEN_HEADER.search(k)},
                "referer": c["referer"], "pagina": page_url,
                "verb": c["decision"]["verb"], "role": c["decision"]["role"], "p_critical": round(c["decision"]["critical"], 3),
                "decided_by": c["decision"]["source"], "critical_reason": c.get("critical_reason"),
                "body": redact(c["req_body"]), "ui_trigger": c["ui_action"],
                "status": c["status"], "respuesta": {"mime": c["res_mime"], "bytes": c["res_size"],
                                                     "titulo": (re.search(r"<title>(.*?)</title>", c["res_text"], re.I | re.S) or [None, None])[1]},
                "campos": campos,
                "depends_on": [{"field": d["field"], "from_har_index": calls[d["from_call"]]["idx"], "response_path": d["from_response_path"],
                                "en_la_operacion": d["from_call"] in op_ids} for d in c["depends_on"]],
            })
        verbs = [st["verb"] for st in pasos if st["verb"] in ("create", "update", "delete")]
        acciones[name] = {"uso_pct": round(100 * len(insts) / total, 1), "veces": len(insts), "pasadas": len({calls[i]["run"] for inst in insts for i in inst["ids"]}),
                          "verbo": verbs[-1] if verbs else (pasos[-1]["verb"] if pasos else "read"), "pasos": pasos}

    login = None
    if login_ids:
        i = min(login_ids)
        c = calls[i]
        pj = page_for(calls, i)
        ctrls = U.parse_controls(calls[pj]["res_text"]) if pj is not None else []
        campos = classify_fields(c, ctrls, {}, set(), set())
        for k, f in campos.items():   # sin variable de entorno, el usuario es el campo visible que no es la clave
            if f["tipo"] == "parametro" and (U.USER_NAME.search(f["campo"]) or f.get("control") in ("text", "email")):
                f["tipo"] = "usuario"
        login = {"har_index": c["idx"], "pagina": calls[pj]["url"] if pj is not None else c["referer"], "method": c["method"], "url": c["url"],
                 "content_type": c["content_type"], "body_kind": c["req_kind"], "campos": campos,
                 "headers": {k: v for k, v in c["req_headers"].items() if k in ("x-requested-with", "accept", "content-type")}}
        # compatibilidad con el conector MCP (connector/src/catalog.ts): el login también va como acción de rol auth
        acciones["iniciar sesión (login)"] = {"uso_pct": 0, "veces": 1, "pasadas": 1, "verbo": "auth", "pasos": [{
            "har_index": c["idx"], "method": c["method"], "url": c["url"], "url_grabada": c["url"], "query": [], "path_template": c["path"],
            "content_type": c["content_type"], "body_kind": c["req_kind"], "headers": {}, "referer": c["referer"], "pagina": login["pagina"],
            "verb": "auth", "role": "auth", "p_critical": 1.0, "decided_by": c["decision"]["source"], "critical_reason": None,
            "body": redact(c["req_body"]), "ui_trigger": c["ui_action"], "status": c["status"], "respuesta": {}, "campos": campos,
            "depends_on": []}]}
    return {"site": site, "origin": f"{calls[0]['scheme']}://{site}" if calls else f"https://{site}",
            "decided_by": "jev" if by_jev else "baseline",
            "stats": {"har_entries": len(entries), "tras_reglas_universales": len(kept), "descartadas": dropped,
                      "criticas": sum(c["critical"] for c in calls), "pasadas": len({c["run"] for c in calls}),
                      "costo_jev": round(sum((c["decision"].get("cost") or 0) for c in calls), 6)},
            "login": login, "acciones": acciones}


def report(out):
    s = out["stats"]
    lines = [f"# Mapping de {out['site']} (decidido por: {out['decided_by']})", "",
             f"{s['har_entries']} requests en el HAR, {s['tras_reglas_universales']} tras reglas universales, {s['criticas']} críticas.",
             f"Descartadas por reglas universales: {s['descartadas']}", ""]
    if out.get("login"):
        lg = out["login"]
        lines.append(f"Login: {lg['method']} `{lg['url']}` (página {lg['pagina']}); campos: " +
                     ", ".join(f"{f['campo'][-30:]}={f['tipo']}" for f in lg["campos"].values()))
        lines.append("")
    for name, a in sorted(out["acciones"].items(), key=lambda kv: -kv[1]["uso_pct"]):
        lines.append(f"## {name}  (verbo: {a['verbo']}, uso {a['uso_pct']}%)")
        for st in a["pasos"]:
            why = f" [{st['critical_reason']}]" if st["critical_reason"] else ""
            lines.append(f"- #{st['har_index']} **{st['method']}** `{st['url'][:110]}` {st['role']}/{st['verb']} p={st['p_critical']}{why}")
            params = [f"{(f.get('label') or f['campo'])[:30]}" for f in st["campos"].values() if f["tipo"] == "parametro"]
            otros = Counter(f["tipo"] for f in st["campos"].values() if f["tipo"] != "parametro")
            lines.append(f"  - parámetros: {', '.join(params) or '-'}; resto: {dict(otros) or '-'}" +
                         (f"; abre antes {st['pagina'][:80]}" if st.get("pagina") else ""))
        lines.append("")
    pend = out.get("formularios_sin_ejecutar") or []
    if pend:
        lines.append("## Formularios de escritura detectados, no enviados (modo seguro)")
        for f in pend:
            campos = ", ".join(x["name"] for x in f["fields"] if x["name"])[:120]
            lines.append(f"- **{f['method']}** `{f['action']}` en \"{f['page_title']}\" botón {f['submits'][:2]} campos: {campos}")
        lines.append("")
    return "\n".join(lines)


if __name__ == "__main__":
    main()
