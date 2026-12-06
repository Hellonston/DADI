#!/usr/bin/env python3
"""dadi-run: ejecuta por HTTP las operaciones que el Mapping dejó en replay.json, como lo haría el navegador.

  dadi-run run --site <id> --op <operación>      (input JSON por stdin; salida JSON por stdout)
  dadi-run list [--site <id>]                     (operaciones e inputs de cada sitio instalado)
  dadi-run verify --site <id> [--allow-writes]    (repite cada operación con los valores grabados y busca el cambio)
  dadi-run install <carpeta_del_run>              (deja el replay.json donde dadi-run lo encuentra)

Lo que resuelve solo, con reglas universales (nada específico de un sitio):
- Login con la credencial (DADI_<SITIO>_SECRET = "usuario:clave", o DADI_USER/DADI_PASS), cookies de sesión,
  y vuelve a entrar si la sesión expira (una página con campo de contraseña es la de login).
- Estado de página: antes de un POST de formulario abre la página y toma los campos ocultos frescos
  (__VIEWSTATE, __EVENTVALIDATION, javax.faces.ViewState, csrf, lo que sea); en respuestas parciales (XML de JSF,
  deltas) toma el valor nuevo del mismo campo.
- Dependencias: ids, tokens y links que salen de respuestas anteriores; timestamps anti-caché.
- Combos: acepta el texto que ve la persona ("Metropolitana") y lo traduce al valor de la opción de la página actual.
- Si el replay HTTP falla (4xx/5xx, sesión que no se mantiene), repite la operación en un navegador real
  (browser_replay.js con Playwright) llenando los mismos campos por nombre. DADI_FORCE_BROWSER=1 lo fuerza.

Compatible con el transport cli de Harness: entorno mínimo, HOME temporal, salida JSON y exit 0.
Solo librería estándar.
"""
import argparse, hashlib, http.client, json, os, re, shutil, ssl, subprocess, sys, time, unicodedata
from urllib.parse import urlencode, urljoin, urlsplit, urlunsplit, parse_qsl, quote

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, HERE)
import universal as U  # noqa: E402

UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 DADI-run/1"
TIMEOUT = float(os.environ.get("DADI_HTTP_TIMEOUT", "30"))
SESSION_TTL = 20 * 60


class Falla(Exception):
    pass


def norm(s):
    return unicodedata.normalize("NFKD", str(s or "")).encode("ascii", "ignore").decode().lower().strip()


# ---------------------------------------------------------------- sitios
def sites_dirs():
    out = []
    if os.environ.get("DADI_SITES"):
        out.append(os.environ["DADI_SITES"])
    out.append(os.path.join(HERE, "sites"))
    return out


def find_replay(site, path=None):
    if path:
        return json.load(open(path, encoding="utf-8")), os.path.dirname(os.path.abspath(path))
    for d in sites_dirs():
        p = os.path.join(d, site, "replay.json")
        if os.path.exists(p):
            return json.load(open(p, encoding="utf-8")), os.path.dirname(p)
    raise Falla(f"No encontré replay.json del sitio {site}. Corre `dadi-run install <carpeta_del_run>` o usa --replay.")


def credentials(replay):
    raw = os.environ.get(replay.get("credentialEnv") or "", "")
    if not raw and os.environ.get("DADI_USER"):
        return os.environ["DADI_USER"], os.environ.get("DADI_PASS", "")
    if not raw:
        cands = [v for k, v in os.environ.items() if re.match(r"^DADI_[A-Z0-9_]+_SECRET$", k)]
        raw = cands[0] if len(cands) == 1 else ""
    if ":" in raw:
        u, p = raw.split(":", 1)
        return u, p
    return (raw or None), None


# ---------------------------------------------------------------- HTTP con sesión
class Sesion:
    def __init__(self, replay, state_dir=None, user=None):
        self.replay = replay
        self.origin = replay.get("origin") or f"https://{replay['site']}"
        self.cookies, self.ctx, self.pages = {}, {}, {}
        self.last_html, self.last = None, None
        self.logged = False
        self.trace = []
        key = hashlib.sha256(f"{replay.get('id')}|{user}".encode()).hexdigest()[:16]
        self.state_path = os.path.join(state_dir, f"{key}.json") if state_dir else None
        if self.state_path and os.path.exists(self.state_path):
            try:
                st = json.load(open(self.state_path))
                if time.time() - st.get("t", 0) < SESSION_TTL:
                    self.cookies, self.ctx, self.logged = st.get("cookies", {}), st.get("ctx", {}), st.get("logged", False)
            except Exception:
                pass

    def save(self):
        if not self.state_path:
            return
        os.makedirs(os.path.dirname(self.state_path), mode=0o700, exist_ok=True)
        tmp = self.state_path + ".tmp"
        with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
            json.dump({"t": time.time(), "cookies": self.cookies, "ctx": {k: v for k, v in self.ctx.items() if len(v) < 4000},
                       "logged": self.logged}, f)
        os.replace(tmp, self.state_path)

    def forget(self):
        self.cookies, self.ctx, self.logged = {}, {}, False
        if self.state_path and os.path.exists(self.state_path):
            os.remove(self.state_path)

    def _conn(self, u):
        host = u.hostname
        port = u.port or (443 if u.scheme == "https" else 80)
        local = host in ("localhost",) or re.match(r"^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)", host or "")
        proxy = None if local else (os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")) if u.scheme == "https" else None
        if u.scheme == "https":
            ctx = ssl.create_default_context(cafile=os.environ.get("SSL_CERT_FILE") or None)
            if proxy:
                pu = urlsplit(proxy)
                c = http.client.HTTPSConnection(pu.hostname, pu.port or 80, timeout=TIMEOUT, context=ctx)
                c.set_tunnel(host, port)
                return c
            return http.client.HTTPSConnection(host, port, timeout=TIMEOUT, context=ctx)
        return http.client.HTTPConnection(host, port, timeout=TIMEOUT)

    def request(self, method, url, body=None, ctype=None, headers=None, referer=None):
        """Una request con las cookies de la sesión; sigue redirecciones como el navegador. Devuelve la respuesta final."""
        cur, m, b = url, method, body
        for hop in range(8):
            u = urlsplit(cur)
            if f"{u.scheme}://{u.netloc}" != self.origin and u.netloc != urlsplit(self.origin).netloc:
                raise Falla(f"Bloqueado: {u.netloc} no es el sitio mapeado ({self.origin})")
            h = {"User-Agent": UA, "Accept": "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
                 "Accept-Language": "es-CL,es;q=0.9"}
            h.update(headers or {})
            if self.cookies:
                h["Cookie"] = "; ".join(f"{k}={v}" for k, v in self.cookies.items())
            if referer:
                h["Referer"] = referer
            data = None
            if b is not None:
                data = b if isinstance(b, bytes) else b.encode("utf-8")
                h["Content-Type"] = ctype or "application/x-www-form-urlencoded"
            t0 = time.time()
            c = self._conn(u)
            try:
                c.request(m, urlunsplit(("", "", u.path or "/", u.query, "")), body=data, headers=h)
                r = c.getresponse()
                raw = r.read()
            except (OSError, http.client.HTTPException) as ex:
                raise Falla(f"No pude conectar con {u.netloc}: {ex}")
            finally:
                c.close()
            hdrs = r.getheaders()
            for k, v in hdrs:
                if k.lower() == "set-cookie":
                    kv = v.split(";")[0]
                    n, _, val = kv.partition("=")
                    if re.search(r"expires=[^;]*19[78]\d|max-age=0", v, re.I) or val == "":
                        self.cookies.pop(n.strip(), None)
                    else:
                        self.cookies[n.strip()] = val.strip()
            self.trace.append({"paso": f"{m} {u.path}{'?' + u.query if u.query else ''}"[:160], "status": r.status, "ms": int(1000 * (time.time() - t0))})
            loc = dict((k.lower(), v) for k, v in hdrs).get("location")
            if r.status in (301, 302, 303, 307, 308) and loc:
                for p, v in U.response_values("", "", [("Location", loc)]):
                    self.ctx[p] = v
                referer = cur
                cur = urljoin(cur, loc)
                if r.status not in (307, 308):
                    m, b = "GET", None
                continue
            res = self._response(r.status, cur, hdrs, raw)
            self.learn(res)
            return res
        raise Falla("Demasiadas redirecciones")

    def _response(self, status, url, hdrs, raw):
        hd = {k.lower(): v for k, v in hdrs}
        mime = hd.get("content-type", "")
        cs = re.search(r"charset=([\w-]+)", mime, re.I)
        cs = cs.group(1) if cs else (re.search(rb"<meta[^>]+charset=[\"']?([\w-]+)", raw[:3000], re.I) or [None, b"utf-8"])[1].decode()
        try:
            text = raw.decode(cs, "replace")
        except LookupError:
            text = raw.decode("utf-8", "replace")
        return {"status": status, "url": url, "mime": mime, "headers": hdrs, "text": text, "raw": raw, "charset": cs}

    def learn(self, res):
        self.last = res
        for p, v in U.response_values(res["text"], res["mime"], res["headers"]):
            self.ctx[p] = v
        t = res["text"]
        if "<input" in t or "<form" in t or "<select" in t:
            path = urlsplit(res["url"]).path
            if t.lstrip().startswith("<?xml") or "<partial-response" in t[:300]:
                self.pages[path] = self.pages.get(path, "") + "\n" + t   # respuesta parcial: se suma a la página
            else:
                self.pages[path] = t
                self.last_html = t


# ---------------------------------------------------------------- ejecución de una operación
class Runner:
    def __init__(self, replay, user, pwd, state_dir=None):
        self.replay, self.user, self.pwd = replay, user, pwd
        self.s = Sesion(replay, state_dir, user)

    # --- login
    def login(self, force=False):
        lg = self.replay.get("login")
        if not lg or (self.s.logged and not force):
            return
        if not self.user or self.pwd is None:
            raise Falla(f"El sitio pide login y falta la credencial ({self.replay.get('credentialEnv')} con formato usuario:clave).")
        if force:
            self.s.cookies, self.s.ctx = {}, {}
        page = self.s.request("GET", lg.get("pagina") or lg["url"])
        if not U.is_login_page(page["text"]) and self.s.cookies and lg.get("body_kind") != "json":
            self.s.logged = True   # ya había sesión
            return
        body = {}
        for key, f in lg["campos"].items():
            if f["donde"] != "body":
                continue
            t, name = f["tipo"], f["campo"]
            if t == "secreto":
                body[name] = self.pwd
            elif t == "usuario":
                body[name] = self.user
            elif t == "estado_pagina":
                v = U.fresh_value(name, page["text"])
                body[name] = v if v is not None else ("" if str(f.get("muestra", "")).startswith("<opaco") else f.get("muestra", ""))
            else:
                body[name] = f.get("muestra", "")
        if not any(f["tipo"] == "usuario" for f in lg["campos"].values()):   # sin marca: el primer campo visible
            for key, f in lg["campos"].items():
                if f["tipo"] == "parametro":
                    body[f["campo"]] = self.user
                    break
        if lg.get("body_kind") == "json":
            data, ctype = json.dumps(body), "application/json"
        else:
            data, ctype = urlencode(body, encoding=page.get("charset") or "utf-8"), "application/x-www-form-urlencoded"
        hdr = {k: v for k, v in (lg.get("headers") or {}).items() if k in ("x-requested-with", "accept")}
        res = self.s.request(lg["method"], lg["url"], data, ctype, hdr, referer=page["url"])
        if res["status"] >= 400 or U.is_login_page(res["text"]):
            raise Falla("El portal rechazó el login: revisa usuario y clave.")
        self.s.logged = True

    # --- valores
    def _subst(self, inputs_by_sample, value):
        return inputs_by_sample.get(str(value)) if value not in (None, "") and len(str(value)) >= 3 else None

    def _page_text(self, step_url, page_url=None):
        for p in (urlsplit(step_url).path, urlsplit(page_url).path if page_url else None):
            if p and p in self.s.pages:
                return self.s.pages[p]
        return self.s.last_html or (self.s.last or {}).get("text", "")

    def _select_value(self, field, value, page_text):
        """Texto visible de una opción -> su valor, con las opciones que la página tiene ahora."""
        for c in U.parse_controls(page_text):
            if c["name"] == field and c["type"] == "select":
                for o in c.get("options", []):
                    if norm(o["label"]) == norm(value) or str(o["value"]) == str(value):
                        return o["value"]
                for o in c.get("options", []):
                    if norm(value) and norm(value) in norm(o["label"]):
                        return o["value"]
        return value

    def value_for(self, i, key, f, ctx_in):
        tgt, given, by_sample, page_text = ctx_in
        name, t = f["campo"], f["tipo"]
        if (i, key) in tgt:
            prop = tgt[(i, key)]
            if prop in given:
                v = given[prop]
                return self._select_value(name, v, page_text) if f.get("control") == "select" or f.get("opciones") else v
            if f["donde"] == "body":
                st = U.form_state(page_text)
                return st.get(name, "")
            return None   # query/path opcional no entregado: no se manda
        if t == "secreto":
            return self.pwd
        if t == "usuario":
            return self.user
        if t == "timestamp":
            return str(int(time.time() * 1000))
        sub = self._subst(by_sample, f.get("muestra"))
        if sub is not None and t in ("dependencia", "constante", "estado_pagina", "sesion"):
            return sub
        if t in ("boton", "constante"):
            return f.get("muestra")
        if t == "estado_pagina":
            v = U.fresh_value(name, page_text)
            if v is None or f.get("control") in ("select", "textarea", "checkbox", "radio"):
                st = U.form_state(page_text + "\n" + U.partial_fragments(page_text))
                if name in st:
                    v = st[name]
                elif f.get("control") in ("checkbox", "radio"):
                    return None   # desmarcado: el navegador no lo manda
            if v is None:
                v = U.fresh_value(name, (self.s.last or {}).get("text", ""))
            if v is not None:
                return v
            m = f.get("muestra")
            return "" if isinstance(m, str) and m.startswith("<opaco") else m
        if t in ("dependencia", "sesion"):
            d = f.get("desde")
            if d and d in self.s.ctx:
                return self.s.ctx[d]
            v = U.fresh_value(name, page_text)
            return v if v is not None else f.get("muestra")
        return f.get("muestra")

    def run(self, opname, given):
        ops = self.replay["operations"]
        if opname not in ops:
            raise Falla(f"La operación {opname} no existe. Disponibles: {', '.join(ops)}")
        op = ops[opname]
        given = {k: v for k, v in (given or {}).items() if v is not None}
        unknown = [k for k in given if k not in op["inputs"]]
        if unknown:
            raise Falla(f"Inputs desconocidos para {opname}: {unknown}. Acepta: {list(op['inputs'])}")
        if op.get("formulario"):
            return self.run_form(op, given)
        tgt = {(t[0], t[1]): prop for prop, inp in op["inputs"].items() for t in inp["targets"]}
        by_sample = {}
        for prop, inp in op["inputs"].items():
            if prop in given:
                for s in (inp.get("valores") or []) + [inp.get("muestra")]:
                    if s not in (None, "") and len(str(s)) >= 3:
                        by_sample[str(s)] = str(given[prop])
        self.login()
        results = []
        for i, st in enumerate(op["pasos"]):
            res = self.step(i, st, tgt, given, by_sample)
            if res is not None and U.is_login_page(res["text"]) and self.replay.get("login"):
                self.login(force=True)   # la sesión expiró: entrar de nuevo y repetir el paso
                res = self.step(i, st, tgt, given, by_sample)
            if res is None:
                continue
            if res["status"] >= 400:
                raise Falla(f"El paso {i + 1} ({st['method']} {urlsplit(st['url']).path}) respondió {res['status']}: "
                            f"{(U.summarize(res['status'], res['url'], res['mime'], res['text']).get('titulo') or '')[:200]}")
            if U.is_login_page(res["text"]) and self.replay.get("login"):
                raise Falla("La sesión no se mantiene después de entrar de nuevo.")
            results.append(res)
        if not results:
            return {"status": 200, "url": self.s.origin, "mime": "", "text": "", "headers": [], "raw": b""}
        return results[-1]

    def step(self, i, st, tgt, given, by_sample):
        page_url = st.get("pagina")
        if page_url:   # abrir la página del formulario para tener su estado fresco
            u = urlsplit(page_url)
            q = [(k, by_sample.get(v, v)) for k, v in parse_qsl(u.query, keep_blank_values=True)]
            page_url = urlunsplit((u.scheme, u.netloc, u.path, urlencode(q), ""))
            self.s.request("GET", page_url)
        page_text = self._page_text(st["url"], page_url)
        cx = (tgt, given, by_sample, page_text)
        u = urlsplit(st["url"])
        # ruta
        segs = u.path.split("/")
        for key, f in st["campos"].items():
            if f["donde"] == "path":
                v = self.value_for(i, key, f, cx)
                if v is None:
                    return None
                segs[f["posicion"]] = quote(str(v), safe="")
        # query
        q = []
        for k, v0 in parse_qsl(u.query, keep_blank_values=True):
            f = st["campos"].get("query." + k)
            v = self.value_for(i, "query." + k, f, cx) if f else v0
            if v is not None:
                q.append((k, v))
        url = urlunsplit((u.scheme, u.netloc, "/".join(segs), urlencode(q), ""))
        # headers
        hdr = {}
        for k, v in (st.get("headers") or {}).items():
            f = st["campos"].get("header." + k)
            if f and f["tipo"] in ("sesion", "dependencia"):
                val = self.s.ctx.get(f.get("desde") or "", None)
                if val is not None:
                    v = (f.get("prefijo") or "") + val
            if k != "accept" or v:
                hdr[k] = v
        # body
        body, ctype = None, None
        if st["method"] not in ("GET", "HEAD"):
            kind = st.get("body_kind")
            fields = {}
            for key, f in st["campos"].items():
                if f["donde"] == "body":
                    v = self.value_for(i, key, f, cx)
                    if v is not None:
                        fields[f["campo"]] = v
            if kind == "json":
                body, ctype = json.dumps(fields, ensure_ascii=False), st.get("content_type") or "application/json"
            elif kind == "raw":
                body, ctype = str(st["campos"].get("body", {}).get("muestra") or ""), st.get("content_type")
            elif kind in ("form", "multipart") or fields:
                cs = re.search(r"charset=([\w-]+)", st.get("content_type") or "")
                body = urlencode({k: ("" if v is None else str(v)) for k, v in fields.items()},
                                 encoding=(cs.group(1) if cs else "utf-8"), errors="replace")
                ctype = "application/x-www-form-urlencoded" + (f"; charset={cs.group(1)}" if cs else "")
        return self.s.request(st["method"], url, body, ctype, hdr, referer=page_url or self.s.last and self.s.last["url"])

    def run_form(self, op, given):
        """Formulario de escritura visto por el explorador y no enviado: abrir la página, completar y enviar."""
        fm = op["formulario"]
        self.login()
        page = self.s.request("GET", fm["pagina"])
        st = U.form_state(page["text"])
        for prop, inp in op["inputs"].items():
            if prop in given:
                st[inp["campo"]] = self._select_value(inp["campo"], given[prop], page["text"])
        btn = next((c for c in U.parse_controls(page["text"]) if c["type"] in ("submit", "image") and
                    (c.get("value") == fm.get("boton") or c["name"] == fm.get("boton"))), None)
        if btn and btn["name"]:
            st[btn["name"]] = btn.get("value") or ""
        action = urljoin(page["url"], fm["action"])
        if fm["method"].upper() == "GET":
            return self.s.request("GET", action.split("?")[0] + "?" + urlencode(st), referer=page["url"])
        return self.s.request("POST", action, urlencode(st), "application/x-www-form-urlencoded", referer=page["url"])


# ---------------------------------------------------------------- navegador (fallback)
def browser_plan(replay, op, given, user, pwd):
    tgt = {(t[0], t[1]): prop for prop, inp in op["inputs"].items() for t in inp["targets"]}
    by_sample = {}
    for prop, inp in op["inputs"].items():
        if prop in given:
            for s in (inp.get("valores") or []) + [inp.get("muestra")]:
                if s not in (None, "") and len(str(s)) >= 3:
                    by_sample[str(s)] = str(given[prop])
    plan = {"origin": replay.get("origin"), "pasos": []}
    lg = replay.get("login")
    if lg:
        plan["login"] = {"pagina": lg.get("pagina") or lg["url"], "user": user, "pass": pwd,
                         "usuario": next((f["campo"] for f in lg["campos"].values() if f["tipo"] == "usuario"), None),
                         "clave": next((f["campo"] for f in lg["campos"].values() if f["tipo"] == "secreto"), None)}
    def sub_url(url):
        u = urlsplit(url)
        q = [(k, by_sample.get(v, v)) for k, v in parse_qsl(u.query, keep_blank_values=True)]
        segs = [by_sample.get(s, s) for s in u.path.split("/")]
        return urlunsplit((u.scheme, u.netloc, "/".join(segs), urlencode(q), ""))
    for i, st in enumerate(op["pasos"]):
        if st.get("pagina"):
            plan["pasos"].append({"abrir": sub_url(st["pagina"])})
        if st["method"] == "GET":
            plan["pasos"].append({"abrir": sub_url(st["url"])})
            continue
        if st.get("body_kind") == "json":
            body = {}
            for key, f in st["campos"].items():
                if f["donde"] == "body":
                    p = tgt.get((i, key))
                    body[f["campo"]] = given.get(p, f.get("muestra")) if p else by_sample.get(str(f.get("muestra")), f.get("muestra"))
            plan["pasos"].append({"fetch": {"method": st["method"], "url": sub_url(st["url"]), "json": body}})
            continue
        llenar, click, evento = {}, None, None
        for key, f in st["campos"].items():
            if f["donde"] != "body":
                continue
            p = tgt.get((i, key))
            if p and p in given:
                llenar[f["campo"]] = given[p]
            elif f["tipo"] == "boton":
                click = f["campo"]
            elif f["tipo"] == "constante" and isinstance(f.get("muestra"), str) and re.match(r"^[\w$:.\-]{3,}$", f["muestra"]) \
                    and f["campo"].startswith("__"):
                evento = f["muestra"]   # el control que hizo postback (lo pone el JS de la página)
        plan["pasos"].append({"llenar": llenar, "click": click, "evento": evento})
    return plan


def run_browser(replay, op, given, user, pwd):
    js = os.path.join(HERE, "browser_replay.js")
    node = shutil.which("node")
    if not node or not os.path.exists(js):
        raise Falla("No hay navegador de respaldo (falta node o browser_replay.js).")
    env = dict(os.environ)
    gl = subprocess.run([node, "-e", "process.stdout.write(require('child_process').execSync('npm root -g').toString())"],
                        capture_output=True, text=True, timeout=20) if not env.get("NODE_PATH") else None
    if gl is not None and gl.returncode == 0:
        env["NODE_PATH"] = os.path.join(HERE, "node_modules") + os.pathsep + gl.stdout.strip()
    p = subprocess.run([node, js], input=json.dumps(browser_plan(replay, op, given, user, pwd)), capture_output=True, text=True,
                       timeout=180, env=env)
    if p.returncode != 0:
        raise Falla(f"El navegador de respaldo también falló: {(p.stderr or p.stdout).strip()[-400:]}")
    out = json.loads(p.stdout)
    if out.get("archivo"):
        import base64
        a = out["archivo"]
        return {"status": 200, "url": out.get("url"), "mime": "application/octet-stream", "text": "", "trace": out.get("trace", []),
                "headers": [("Content-Disposition", f"attachment; filename={a.get('nombre')}")], "raw": base64.b64decode(a.get("base64") or "")}
    return {"status": out.get("status") or 200, "url": out.get("url"), "mime": "text/html", "headers": [], "text": out.get("html", ""),
            "raw": b"", "trace": out.get("trace", [])}


# ---------------------------------------------------------------- comandos
def output_of(res, opname, via, trace, t0, op):
    summ = U.summarize(res["status"], res["url"], res["mime"], res["text"], res["headers"], res.get("raw", b""))
    errores = [m for m in summ.get("mensajes", []) if re.search(r"error|inv[aá]lid|debe |obligatori|incorrect|no corresponde|seleccione|requerido|no existe", m, re.I)]
    return {"ok": not errores, "operacion": opname, "accion": op.get("accion"), "via": via,
            **({"errores": errores} if errores else {}), "resultado": summ, "pasos": trace, "ms": int(1000 * (time.time() - t0))}


def cmd_run(a):
    replay, sdir = find_replay(a.site, a.replay)
    raw = sys.stdin.read() if not sys.stdin.isatty() else ""
    given = json.loads(raw) if raw.strip() else {}
    user, pwd = credentials(replay)
    out = run_op(replay, a.op, given, user, pwd, state_dir(sdir))
    print(json.dumps(out, ensure_ascii=False))
    return 0


def state_dir(sdir):
    return os.environ.get("DADI_STATE_DIR") or os.path.join(sdir, ".sesiones")


def run_op(replay, opname, given, user, pwd, sdir, force_browser=None):
    t0 = time.time()
    op = replay["operations"].get(opname)
    if op is None:
        raise Falla(f"La operación {opname} no existe. Disponibles: {', '.join(replay['operations'])}")
    force_browser = os.environ.get("DADI_FORCE_BROWSER") == "1" if force_browser is None else force_browser
    r = Runner(replay, user, pwd, sdir)
    if not force_browser:
        try:
            res = r.run(opname, given)
            r.s.save()
            return output_of(res, opname, "http", r.s.trace, t0, op)
        except Falla as ex:
            r.s.forget()
            err = str(ex)
            if not op.get("pasos"):
                raise
    else:
        err = "forzado por DADI_FORCE_BROWSER"
    res = run_browser(replay, op, given, user, pwd)
    out = output_of(res, opname, "navegador", res.get("trace", []), t0, op)
    out["motivo_navegador"] = err
    return out


def cmd_list(a):
    found = {}
    for d in sites_dirs():
        if os.path.isdir(d):
            for s in sorted(os.listdir(d)):
                p = os.path.join(d, s, "replay.json")
                if os.path.exists(p) and (not a.site or a.site == s):
                    found[s] = json.load(open(p, encoding="utf-8"))
    out = {s: {"origin": r.get("origin"), "credencial": r.get("credentialEnv"),
               "operaciones": {k: {"effect": o.get("effect"), "inputs": list(o["inputs"]), "uso_pct": o.get("uso_pct")}
                               for k, o in r["operations"].items()}} for s, r in found.items()}
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


def cmd_install(a):
    rp = os.path.join(a.run_dir, "replay.json")
    replay = json.load(open(rp, encoding="utf-8"))
    dest = os.path.join(os.environ.get("DADI_SITES") or os.path.join(HERE, "sites"), replay["id"])
    os.makedirs(dest, exist_ok=True)
    shutil.copy(rp, os.path.join(dest, "replay.json"))
    idp = os.path.join(a.run_dir, "integration_definition.json")
    if os.path.exists(idp):
        shutil.copy(idp, os.path.join(dest, "integration_definition.json"))
    print(json.dumps({"instalado": replay["id"], "en": dest, "credencial": replay.get("credentialEnv"),
                      "operaciones": list(replay["operations"])}, ensure_ascii=False))
    return 0


def sample_input(op):
    out = {}
    for prop, inp in op["inputs"].items():
        v = inp.get("muestra")
        if v in (None, "") or str(v).startswith("<"):
            continue
        for o in inp.get("opciones") or []:
            if str(o.get("valor")) == str(v) and o.get("texto"):
                v = o["texto"]
        out[prop] = v
    return out


def text_of(out):
    r = out.get("resultado") or {}
    return json.dumps({k: r.get(k) for k in ("json", "tablas", "texto", "mensajes", "archivo")}, ensure_ascii=False)


def cmd_verify(a):
    replay, sdir = find_replay(a.site, a.replay)
    user, pwd = credentials(replay)
    ops = replay["operations"]
    names = [x for x in (a.ops.split(",") if a.ops else ops)]
    order = {"read": 0, "create": 1, "update": 2, "write": 2, "delete": 3}
    names.sort(key=lambda k: order.get(ops[k].get("verbo") if ops[k].get("effect") == "write" else "read", 2))
    snap_ops = [k for k in ops if ops[k].get("effect") == "read" and ops[k].get("pasos") and
                not any(i.get("requerido") for i in ops[k]["inputs"].values())]

    def snapshot():
        txt = ""
        for k in snap_ops:
            try:
                txt += text_of(run_op(replay, k, {}, user, pwd, state_dir(sdir), force_browser=a.browser))
            except Falla:
                pass
        return txt

    results = {}
    for k in names:
        op = ops[k]
        inp = sample_input(op)
        if op.get("effect") == "write" and not a.allow_writes:
            results[k] = {"estado": "omitida", "motivo": "escritura: usa --allow-writes solo en sitios de prueba"}
            continue
        if op.get("sin_verificar") and not a.allow_writes:
            results[k] = {"estado": "omitida", "motivo": "formulario visto por el explorador y nunca enviado"}
            continue
        try:
            before = snapshot() if op.get("effect") == "write" else ""
            out = run_op(replay, k, inp, user, pwd, state_dir(sdir), force_browser=a.browser)
            r = out["resultado"]
            last = (op.get("pasos") or [{}])[-1].get("respuesta") or {}
            if op.get("effect") == "read":
                same = (last.get("titulo") and r.get("titulo") and norm(last["titulo"]) == norm(r["titulo"])) or \
                       (last.get("mime") and (r.get("mime") or "").split(";")[0] == last["mime"].split(";")[0]) or "json" in r
                ok = out["ok"] and (r.get("status") or 200) < 400 and bool(same)
                results[k] = {"estado": "verificada" if ok else "falló", "via": out["via"], "ms": out["ms"], "input": inp,
                              "evidencia": (r.get("titulo") or r.get("archivo") or (str(r.get("json"))[:80] if "json" in r else ""))}
            else:
                after = snapshot()
                nuevos = [ln for ln in re.split(r"[\[\]{},]", after) if ln.strip() and ln not in before]
                vals = [str(v) for v in inp.values() if len(str(v)) >= 3]
                hit = [v for v in vals if any(norm(v) in norm(n) for n in nuevos)]
                msg = r.get("mensajes") or []
                ok = out["ok"] and (bool(hit) or bool(msg))
                results[k] = {"estado": "verificada" if ok else ("ejecutada sin evidencia" if out["ok"] else "falló"),
                              "via": out["via"], "ms": out["ms"], "input": inp,
                              "evidencia": (f"aparece {hit[:2]} en {', '.join(snap_ops)}" if hit else "") + (f" mensaje: {msg[0]}" if msg else ""),
                              **({"errores": out.get("errores")} if out.get("errores") else {})}
        except Falla as ex:
            results[k] = {"estado": "falló", "error": str(ex)[:300], "input": inp}
    summary = {"sitio": replay["id"], "verificadas": sum(r["estado"] == "verificada" for r in results.values()),
               "total": len(results), "operaciones": results}
    json.dump(summary, open(os.path.join(sdir, "verificacion.json"), "w", encoding="utf-8"), indent=2, ensure_ascii=False)
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0 if all(r["estado"] in ("verificada", "omitida") for r in results.values()) else 3


def main(argv=None):
    ap = argparse.ArgumentParser(prog="dadi-run")
    sp = ap.add_subparsers(dest="cmd", required=True)
    r = sp.add_parser("run"); r.add_argument("--site", required=True); r.add_argument("--op", required=True); r.add_argument("--replay")
    li = sp.add_parser("list"); li.add_argument("--site")
    v = sp.add_parser("verify"); v.add_argument("--site", required=True); v.add_argument("--replay"); v.add_argument("--ops")
    v.add_argument("--allow-writes", action="store_true"); v.add_argument("--browser", action="store_true")
    ins = sp.add_parser("install"); ins.add_argument("run_dir")
    a = ap.parse_args(argv)
    try:
        return {"run": cmd_run, "list": cmd_list, "verify": cmd_verify, "install": cmd_install}[a.cmd](a)
    except Falla as ex:
        print(json.dumps({"ok": False, "error": str(ex)}, ensure_ascii=False))
        print(f"dadi-run: {ex}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
