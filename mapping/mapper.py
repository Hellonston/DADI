#!/usr/bin/env python3
"""DADI mapping generalista: HAR (+ log de acciones opcional) + descripción del trabajo -> acciones de negocio.

Principio: el código solo tiene reglas universales (válidas para cualquier sitio y stack).
Todo lo que depende del sitio lo decide la Decisions API (Jev) a partir del HAR y de la tarea.

  1. Reglas universales: fuera estáticos, telemetría conocida, preflight, terceros, 304, polling.
  2. Cada request que queda se describe en forma compacta (método, URL con ids genéricos,
     body con tokens opacos recortados, respuesta resumida, acción UI si hay log).
  3. Jev responde por request: rol, si es crítica, verbo real (crear/leer/actualizar/borrar/auth)
     y a cuál acción de negocio de la tarea corresponde. Así un POST a la misma URL en WebForms,
     JSF o PHP queda separado por lo que realmente hace, sin reglas por framework.
  4. Clausura de dependencias (universal): si una request crítica usa un valor que salió de
     otra respuesta (token, id, viewstate, input oculto, cookie), esa otra también es crítica.
  5. Agrupa en acciones de negocio con sus pasos en orden y calcula % de uso para priorizar.

Uso:
  python3 mapper.py capture/ --task-file tarea.md --actions "crear guía,anular guía,..."
  OPENROUTER_API_KEY=... activa Jev. DADI_JEV_MODEL (default typesafe/jev-latest).
  Sin key usa una heurística universal (línea base, para comparar).
Solo librería estándar.
"""
import argparse, base64, json, os, re, sys, urllib.request
from collections import OrderedDict, Counter
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlsplit, parse_qsl

# ---------------- reglas universales ----------------
STATIC_EXT = re.compile(r"\.(js|mjs|css|png|jpe?g|gif|svg|ico|webp|avif|bmp|woff2?|ttf|eot|otf|map|mp4|webm|mp3)$", re.I)
STATIC_MIME = re.compile(r"^(image|font|audio|video)/|javascript|ecmascript|text/css", re.I)
TELEMETRY_HOSTS = re.compile(
    r"google-analytics|googletagmanager|doubleclick|facebook\.(com|net)|hotjar|segment\.(io|com)|mixpanel|sentry|"
    r"newrelic|nr-data|datadoghq|clarity\.ms|amplitude|intercom|fullstory|optimizely|cloudflareinsights|recaptcha|gstatic|"
    r"fonts\.googleapis|bing\.com|linkedin\.com/px|tiktok|matomo|piwik", re.I)
ID_SEG = re.compile(r"^(\d+|[0-9a-f]{8}-[0-9a-f-]{27,}|[0-9a-f]{16,}|[A-Za-z0-9_-]{24,})$", re.I)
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


def load(capture_dir):
    names = sorted(os.listdir(capture_dir))
    har_name = "network.har" if "network.har" in names else next(f for f in names if f.endswith(".har"))
    har = json.load(open(os.path.join(capture_dir, har_name), encoding="utf-8"))
    ap = os.path.join(capture_dir, "actions.jsonl")
    actions = [json.loads(l) for l in open(ap, encoding="utf-8") if l.strip()] if os.path.exists(ap) else []
    return har["log"]["entries"], actions


def iso_ms(s):
    from datetime import datetime
    return int(datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp() * 1000)


def body_text(content):
    t = (content or {}).get("text") or ""
    if (content or {}).get("encoding") == "base64":
        try:
            t = base64.b64decode(t).decode("utf-8", "replace")
        except Exception:
            return ""
    return t


def site_of(host):
    return ".".join((host or "").split(".")[-2:])


def universal_filter(entries, site_host):
    kept, dropped = [], Counter()
    for e in entries:
        req, res = e["request"], e["response"]
        url, method = req["url"], req["method"].upper()
        sp = urlsplit(url)
        mime = (res.get("content") or {}).get("mimeType", "")
        if not url.startswith("http"):
            dropped["no_http"] += 1
        elif method == "OPTIONS":
            dropped["preflight"] += 1
        elif TELEMETRY_HOSTS.search(sp.netloc + sp.path):
            dropped["telemetria"] += 1
        elif method in ("GET", "HEAD") and (STATIC_EXT.search(sp.path) or STATIC_MIME.search(mime)):
            dropped["estatico"] += 1
        elif site_host and site_of(sp.hostname) != site_of(site_host):
            dropped["tercero"] += 1
        elif method == "GET" and res.get("status") in (0, 204, 304):
            dropped["sin_contenido"] += 1
        else:
            kept.append(e)
    return kept, dict(dropped)


def template_path(path):
    return "/".join("{id}" if s and ID_SEG.match(s) else s for s in path.split("/")) or "/"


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
    return ("raw", txt[:300]) if txt else (None, None)


def leaf_values(obj, prefix=""):
    if isinstance(obj, dict):
        for k, v in obj.items():
            yield from leaf_values(v, f"{prefix}.{k}" if prefix else k)
    elif isinstance(obj, list):
        for i, v in enumerate(obj[:30]):
            yield from leaf_values(v, f"{prefix}[{i}]")
    elif obj is not None:
        yield prefix, str(obj)


def redact(obj, depth=0):
    """Body legible para Jev: recorta tokens opacos, limita tamaño."""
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
    hdr = {h["name"].lower(): h["value"] for h in c["res_headers"]}
    extra = {k: hdr[k] for k in ("location", "content-disposition") if k in hdr}
    return json.dumps({"mime": c["res_mime"], **extra, "texto": re.sub(r"<[^>]+>", " ", t)[:300]}, ensure_ascii=False)


# ---------------- correlación con log de acciones (opcional) ----------------
def correlate(t_ms, actions, window_ms):
    """La intención vigente (hasta la siguiente) manda; si no hay, el último click/submit dentro de la ventana."""
    it, best = None, None
    for a in actions:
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


# ---------------- dependencias (universal) ----------------
def find_dependencies(calls):
    seen = []
    for i, c in enumerate(calls):
        sp = urlsplit(c["url"])
        vals = [("path", s) for s in sp.path.split("/") if s and ID_SEG.match(s)]
        vals += [("query." + k, v) for k, v in parse_qsl(sp.query)]
        if isinstance(c["req_body"], (dict, list)):
            vals += [("body." + p, v) for p, v in leaf_values(c["req_body"])]
        for h, v in c["req_headers"].items():
            if re.search(r"token|csrf|xsrf|authorization|api-key", h):
                vals.append(("header." + h, v.replace("Bearer ", "")))
        deps = []
        for field, v in vals:
            if len(v) < 4 or v.lower() in ("true", "false", "null", "none"):
                continue
            for j, rpath, rv in reversed(seen):
                if rv == v:
                    deps.append({"field": field, "from_call": j, "from_response_path": rpath})
                    break
        c["depends_on"] = deps
        if isinstance(c["res_json"], (dict, list)):
            seen += [(i, p, v) for p, v in leaf_values(c["res_json"])]
        full = c["res_text_full"]
        if full.lstrip().startswith("<") or "html" in c["res_mime"] or "xml" in c["res_mime"]:
            for m in re.finditer(r"<input[^>]*>", full, re.I):
                n = re.search(r'name=["\']([^"\']+)', m.group(0)); v = re.search(r'value=["\']([^"\']*)', m.group(0))
                if n and v and v.group(1):
                    seen.append((i, "html.input." + n.group(1), v.group(1)))
            for m in re.finditer(r'<update id="([^"]+)"><!\[CDATA\[([^\]<]{4,300})\]\]>', full):
                seen.append((i, "xml.update." + m.group(1), m.group(2)))  # respuestas AJAX parciales
            for m in re.finditer(r'[?&]([A-Za-z_]+)=([A-Za-z0-9_-]{3,})', full):
                seen.append((i, "html.link." + m.group(1), m.group(2)))
        for h in c["res_headers"]:
            hn = h["name"].lower()
            if hn == "set-cookie":
                seen.append((i, "set-cookie", h["value"].split(";")[0].split("=", 1)[-1]))
            if hn == "location":
                seen += [(i, "location." + k, v) for k, v in parse_qsl(urlsplit(h["value"]).query)]
                seen += [(i, "location.path", s) for s in urlsplit(h["value"]).path.split("/") if s and ID_SEG.match(s)]
    return calls


# ---------------- decisión: Jev o línea base universal ----------------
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
    elif re.search(r"login|logout|signin|signout|auth|session|token", path):
        role, verb = "auth", "auth"
    elif m == "DELETE":
        role, verb = "business_write", "delete"
    elif m in ("PUT", "PATCH"):
        role, verb = "business_write", "update"
    elif m == "POST":
        role, verb = "business_write", "create"
    elif c["res_json"] is not None or "attachment" in c["res_disposition"] or \
            re.search(r"pdf|excel|spreadsheet|csv|msword|officedocument|octet-stream", c["res_mime"]):
        role, verb = "business_read", "read"
    elif "html" in c["res_mime"] and urlsplit(c["url"]).query:
        role, verb = "business_read", "read"
    elif "html" in c["res_mime"]:
        role, verb = "form_page", "read"
    else:
        role, verb = "noise", "none"
    crit = {"business_write": 0.85, "business_read": 0.7, "auth": 0.8, "form_page": 0.3, "ui_support": 0.2, "noise": 0.05}[role]
    text = " ".join(filter(None, [c["ui_action"], c["url"], json.dumps(c["req_body"], ensure_ascii=False) if c["req_body"] else ""]))
    return {"role": role, "critical": crit, "verb": verb, "business_action": guess_action(text, business_actions), "source": "baseline"}


def jev_state(c, task):
    sp = urlsplit(c["url"])
    return json.dumps({
        "trabajo_de_la_persona": task[:1500],
        "request": {"metodo": c["method"], "url": f"{sp.netloc}{template_path(sp.path)}", "query": dict(parse_qsl(sp.query)),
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


# ---------------- main ----------------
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
    ap.add_argument("--dump-jev", help="escribe aquí (jsonl) el body exacto que se enviaría a Jev por cada request")
    a = ap.parse_args()
    task = open(a.task_file, encoding="utf-8").read() if a.task_file else a.task
    biz = [x.strip() for x in a.actions.split(",") if x.strip()]

    entries, actions = load(a.capture_dir)
    for n, e in enumerate(entries):
        e["_idx"] = n
    entries.sort(key=lambda e: e["startedDateTime"])
    site = a.site or next((urlsplit(x["page"]).hostname for x in actions if x.get("page")), None) \
        or urlsplit(entries[0]["request"]["url"]).hostname
    kept, dropped = universal_filter(entries, site)

    calls = []
    for e in kept:
        req, res = e["request"], e["response"]
        t = iso_ms(e["startedDateTime"])
        kind, b = parse_body(req)
        rtxt = body_text(res.get("content"))
        try:
            rj = json.loads(rtxt) if rtxt.strip()[:1] in ("{", "[") else None
        except Exception:
            rj = None
        hdr = {h["name"].lower(): h["value"] for h in res.get("headers", [])}
        sp = urlsplit(req["url"])
        calls.append({
            "t": t, "idx": e["_idx"], "method": req["method"].upper(), "url": req["url"], "scheme": sp.scheme, "host": sp.netloc,
            "path": template_path(sp.path), "req_headers": {h["name"].lower(): h["value"] for h in req.get("headers", [])
                                                           if h["name"].lower() not in ("cookie", "user-agent")},
            "req_kind": kind, "req_body": b, "status": res.get("status"), "res_headers": res.get("headers", []),
            "res_mime": (res.get("content") or {}).get("mimeType", ""), "res_disposition": hdr.get("content-disposition", ""),
            "res_json": rj, "res_text": rtxt[:3000], "res_text_full": rtxt,
            "ui_action": action_label(correlate(t, actions, a.window_ms)),
        })
    # polling (universal): la misma request GET repetida a intervalos regulares
    groups = {}
    for c in calls:
        sig = json.dumps(redact(c["req_body"]), sort_keys=True, default=str) if c["req_body"] is not None else ""
        # con body: el mismo body (sin tokens) repetido en cualquier pantalla; sin body: misma URL
        groups.setdefault((c["method"], c["host"], sig) if sig and sig != "{}" else (c["method"], c["host"], c["path"]), []).append(c)
    for key_, cs in groups.items():
        ts = [c["t"] for c in cs]
        gaps = [y - x for x, y in zip(ts, ts[1:])]
        regular = len(cs) >= 4 and (max(gaps) - min(gaps)) < 0.6 * (sum(gaps) / len(gaps)) + 500
        polling = regular or (len(cs) >= 4 and len(key_) == 3 and key_[2] not in (c["path"] for c in cs))
        for c in cs:
            c["polling"] = polling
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

    # instancias de acciones de negocio: pasos críticos consecutivos con la misma acción
    instances = []
    for c in calls:
        if not c["critical"]:
            continue
        name = c["decision"]["business_action"] or c["ui_action"] or f"{c['decision']['verb']} {c['path']}"
        if not instances or instances[-1]["action"] != name:
            instances.append({"action": name, "steps": []})
        instances[-1]["steps"].append(c)
    by_action = OrderedDict()
    for inst in instances:
        acc = by_action.setdefault(inst["action"], {"pasos": OrderedDict(), "conteo": Counter()})
        for c in inst["steps"]:
            k = (c["method"], c["host"], c["path"])
            acc["conteo"][k] += 1
            if k not in acc["pasos"]:
                acc["pasos"][k] = {
                    "har_index": c["idx"], "method": c["method"], "url": f"{c['scheme']}://{c['host']}{c['path']}",
                    "query": [q for q, _ in parse_qsl(urlsplit(c["url"]).query)],
                    "verb": c["decision"]["verb"], "role": c["decision"]["role"], "p_critical": round(c["decision"]["critical"], 3),
                    "decided_by": c["decision"]["source"], "critical_reason": c.get("critical_reason"),
                    "body": redact(c["req_body"]), "ui_trigger": c["ui_action"],
                    "depends_on": [{"field": d["field"], "from_har_index": calls[d["from_call"]]["idx"], "response_path": d["from_response_path"]}
                                   for d in c["depends_on"]],
                }
    total = sum(max(v["conteo"].values()) for v in by_action.values()) or 1
    for name, acc in list(by_action.items()):
        steps = list(acc["pasos"].values())
        veces = max(acc["conteo"].values())
        verbs = [st["verb"] for st in steps if st["verb"] not in ("read", "none", "auth")]
        by_action[name] = {"uso_pct": round(100 * veces / total, 1), "veces": veces,
                           "verbo": verbs[-1] if verbs else steps[-1]["verb"], "pasos": steps}

    per_req = [{"index": c["idx"], "critical": c["critical"], "role": c["decision"]["role"], "verb": c["decision"]["verb"],
                "business_action": c["decision"]["business_action"], "p_critical": c["decision"]["critical"],
                "decided_by": c["decision"]["source"]} for c in calls]
    od = a.capture_dir
    json.dump(sorted(per_req, key=lambda r: r["index"]), open(os.path.join(od, "decisiones_por_request.json"), "w"), indent=1, ensure_ascii=False)
    out = {"site": site, "decided_by": "jev" if key and not a.no_jev else "baseline",
           "stats": {"har_entries": len(entries), "tras_reglas_universales": len(kept), "descartadas": dropped,
                     "criticas": sum(c["critical"] for c in calls),
                     "costo_jev": round(sum((c["decision"].get("cost") or 0) for c in calls), 6)},
           "acciones": by_action}
    fp = os.path.join(a.capture_dir, "forms.json")
    if os.path.exists(fp):  # del explorador: formularios de escritura vistos pero no enviados (modo seguro)
        out["formularios_sin_ejecutar"] = [f for f in json.load(open(fp, encoding="utf-8")) if not f.get("executed")]
    json.dump(out, open(os.path.join(od, "mapping.json"), "w"), indent=2, ensure_ascii=False)
    open(os.path.join(od, "report.md"), "w").write(report(out))
    print(report(out))
    # salida final: integration definition v2 del equipo (research-code-daniel/docs/03)
    import importlib.util
    spec = importlib.util.spec_from_file_location("to_definition", os.path.join(os.path.dirname(os.path.abspath(__file__)), "to_definition.py"))
    td = importlib.util.module_from_spec(spec); spec.loader.exec_module(td)
    try:
        definition, replay = td.build(out)
        json.dump(definition, open(os.path.join(od, "integration_definition.json"), "w", encoding="utf-8"), indent=2, ensure_ascii=False)
        json.dump(replay, open(os.path.join(od, "replay.json"), "w", encoding="utf-8"), indent=2, ensure_ascii=False)
        print(f"integration_definition.json: {len(definition['operations'])} operations, probe={definition['probe']['operation']}")
    except SystemExit as ex:
        print(ex)


def report(out):
    s = out["stats"]
    lines = [f"# Mapping de {out['site']} (decidido por: {out['decided_by']})", "",
             f"{s['har_entries']} requests en el HAR, {s['tras_reglas_universales']} tras reglas universales, {s['criticas']} críticas.",
             f"Descartadas por reglas universales: {s['descartadas']}", ""]
    for name, a in sorted(out["acciones"].items(), key=lambda kv: -kv[1]["uso_pct"]):
        lines.append(f"## {name}  (verbo: {a['verbo']}, uso {a['uso_pct']}%)")
        for st in a["pasos"]:
            dep = "; ".join(f"{d['field'][:40]} <- #{d['from_har_index']}" for d in st["depends_on"][:4]) or "-"
            why = f" [{st['critical_reason']}]" if st["critical_reason"] else ""
            lines.append(f"- #{st['har_index']} **{st['method']}** `{st['url']}` {st['role']}/{st['verb']} p={st['p_critical']}{why}")
            lines.append(f"  - depende de: {dep}")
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
