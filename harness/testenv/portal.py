# Stateful copy of connector/demo/portal_php.py, used as the harness test environment.
# Same routes, HTML shape, port and login, so connector/catalog/portal_php/mapping.json replays
# against it unchanged. What differs is what makes writes testable: orders and phone updates are
# stored, the search really filters, and /admin/* exposes the state to the tests.
# python3 portal.py  ->  http://127.0.0.1:8770/   (user demo / password demo)
import html, http.server, json, re, secrets, threading, unicodedata
from urllib.parse import urlsplit, parse_qs

SEED = [("ACME LTDA", "76.111.222-3"), ("FERRETERIA SUR", "77.333.444-5"), ("AGRICOLA NORTE", "78.555.666-7")]
# ThreadingHTTPServer serves each request on its own thread, and they all share this state.
LOCK = threading.Lock()
SESSIONS = set()
CUSTOMERS = {}
ORDERS = []


def reset():
    with LOCK:
        CUSTOMERS.clear()
        ORDERS.clear()
        for i, (nombre, rut) in enumerate(SEED, 1):
            CUSTOMERS[i] = {"id": i, "nombre": nombre, "rut": rut, "telefono": ""}


def norm(s):
    # A voice agent sends what it heard ("Ferretería Sur"); the legacy data has no accents or lowercase.
    return "".join(c for c in unicodedata.normalize("NFD", s) if unicodedata.category(c) != "Mn").lower().strip()


def search(q):
    needle = norm(q)
    # People dictate a RUT with or without dots and dash, so both sides are compared without them.
    rut_needle = re.sub(r"[.\-\s]", "", needle)
    return [c for c in CUSTOMERS.values() if needle in norm(c["nombre"]) or (rut_needle and rut_needle in re.sub(r"[.\-]", "", c["rut"]).lower())]


def page(title, body):
    return f"""<html><head><title>{title}</title><link rel=stylesheet href=/css/estilo.css></head><body><img src=/img/logo.gif>
<div id=menu><a href=index.php>Inicio</a> | <a href=clientes.php>Clientes</a> | <a href=buscar.php>Buscar</a> | <a href=nuevo_pedido.php>Nuevo pedido</a> | <a href=logout.php>Salir</a></div>{body}</body></html>""".encode("latin-1", "replace")


class H(http.server.BaseHTTPRequestHandler):
    def log_message(s, *a): pass

    def out(s, code, body=b"", ct="text/html; charset=ISO-8859-1", hdr=()):
        s.send_response(code); s.send_header("Content-Type", ct); s.send_header("X-Powered-By", "PHP/5.3.3")
        for k, v in hdr: s.send_header(k, v)
        s.send_header("Content-Length", len(body)); s.end_headers(); s.wfile.write(body)

    def send_json(s, data):
        with LOCK: body = json.dumps(data).encode()
        return s.out(200, body, "application/json")

    def authed(s):
        c = s.headers.get("Cookie", "")
        return any(f"PHPSESSID={x}" in c for x in SESSIONS)

    def do_GET(s):
        u = urlsplit(s.path); q = parse_qs(u.query, keep_blank_values=True); p = u.path
        # Test-only endpoints. They are not in the mapping, so the agent cannot reach them, and they
        # skip the login: a test must read the system of record directly. Asserting on the agent's
        # reply or on the connector's response only proves what they claim, not what was written.
        if p == "/admin/pedidos.json": return s.send_json(ORDERS)
        if p == "/admin/clientes.json": return s.send_json(list(CUSTOMERS.values()))
        if p.endswith(".css"): return s.out(200, b"body{font:12px Arial}", "text/css")
        if p.endswith(".gif"): return s.out(200, b"GIF89a", "image/gif")
        if p in ("/", "/login.php"):
            return s.out(200, page("Ingreso", '<form method=post action=login.php><input name=usuario><input type=password name=clave><input type=submit value=Entrar></form>'))
        if not s.authed(): return s.out(302, hdr=[("Location", "/login.php")])
        if p == "/index.php": return s.out(200, page("Inicio", "<p>Bienvenido al sistema de pedidos</p>"))
        if p == "/clientes.php":
            rows = "".join(f'<tr><td><a href="cliente.php?id={c["id"]}">{c["nombre"]}</a></td><td>{c["rut"]}</td><td><a href="eliminar_cliente.php?id={c["id"]}">Eliminar</a></td></tr>' for c in list(CUSTOMERS.values()))
            return s.out(200, page("Clientes", f"<table>{rows}</table>"))
        if p == "/cliente.php":
            cid = q.get("id", ["0"])[0]
            c = CUSTOMERS.get(int(cid) if cid.isdecimal() else 0, {"id": 0, "nombre": "?", "rut": "?", "telefono": ""})
            tok = secrets.token_hex(16)
            return s.out(200, page(f"Cliente {c['nombre']}", f'<h2>{c["nombre"]}</h2><form method=post action="guardar_cliente.php"><input type=hidden name=id value="{c["id"]}"><input type=hidden name=token value="{tok}"><label for=tel>Teléfono</label><input id=tel name=telefono value="{html.escape(c["telefono"])}"><input type=submit value="Guardar cambios"></form><script>fetch("api/saldo.php?id={c["id"]}")</script>'))
        if p == "/api/saldo.php": return s.out(200, json.dumps({"id": q.get("id", [""])[0], "saldo": 125000, "moneda": "CLP"}).encode(), "application/json")
        if p == "/buscar.php":
            res = msg = ""
            if "q" in q:
                hits = search(q["q"][0])
                res = "".join(f'<li><a href="cliente.php?id={c["id"]}">{c["nombre"]}</a></li>' for c in hits)
                # An empty <ul> is easy to misread as "the page did not load"; legacy portals say it in words.
                if not hits: msg = "<p>No se encontraron clientes</p>"
            return s.out(200, page("Buscar clientes", f'<form method=get action=buscar.php><input name=q placeholder="Nombre o RUT"><input type=submit value=Buscar></form><ul>{res}</ul>{msg}'))
        if p == "/nuevo_pedido.php":
            opts = "".join(f'<option value={c["id"]}>{c["nombre"]}</option>' for c in list(CUSTOMERS.values()))
            return s.out(200, page("Nuevo pedido", f'<form method=post action=guardar_pedido.php><select name=cliente_id><option value="">--</option>{opts}</select><input name=producto><input type=number name=cantidad><input type=submit value="Crear pedido"></form>'))
        if p in ("/logout.php", "/eliminar_cliente.php"): return s.out(200, page("X", "<p>esto no debió visitarse</p>"))
        return s.out(404, page("404", "no existe"))

    def do_POST(s):
        n = int(s.headers.get("Content-Length", 0)); d = parse_qs(s.rfile.read(n).decode()); p = urlsplit(s.path).path
        field = lambda k: d.get(k, [""])[0].strip()
        # Test-only, see do_GET: every run starts from the same data, so one run cannot pass or fail
        # because of what the previous one wrote.
        if p == "/admin/reset":
            reset()
            return s.send_json({"ok": True})
        if p == "/login.php":
            if field("usuario") == "demo" and field("clave") == "demo":
                sid = secrets.token_hex(13); SESSIONS.add(sid)
                return s.out(302, hdr=[("Location", "/index.php"), ("Set-Cookie", f"PHPSESSID={sid}; path=/")])
            return s.out(200, page("Ingreso", "<p>Clave incorrecta</p>"))
        if not s.authed(): return s.out(302, hdr=[("Location", "/login.php")])
        # Errors come back as a 200 page with a message, like the PHP original would: the caller has
        # to read the page to know whether the write happened.
        if p == "/guardar_pedido.php":
            cid, producto, cantidad = field("cliente_id"), field("producto"), field("cantidad")
            errors = []
            with LOCK:
                c = CUSTOMERS.get(int(cid)) if cid.isdecimal() else None
                if not cid: errors.append("debe seleccionar un cliente")
                elif not c: errors.append(f"el cliente {cid} no existe")
                if not producto: errors.append("falta el producto")
                if not re.fullmatch(r"[0-9]+", cantidad) or int(cantidad) < 1: errors.append("la cantidad debe ser un entero positivo")
                if not errors:
                    order = {"id": len(ORDERS) + 1, "cliente_id": str(c["id"]), "cliente": c["nombre"], "producto": producto, "cantidad": int(cantidad)}
                    ORDERS.append(order)
            if errors: return s.out(200, page("Error", f"<p>ERROR: pedido no creado. {html.escape('; '.join(errors))}</p>"))
            return s.out(200, page("Guardado", f'<p>Pedido N° {order["id"]} creado: {order["cantidad"]} x {html.escape(producto)} para {c["nombre"]}</p>'))
        if p == "/guardar_cliente.php":
            cid = field("id")
            with LOCK:
                c = CUSTOMERS.get(int(cid)) if cid.isdecimal() else None
                if c: c["telefono"] = field("telefono")
            if not c: return s.out(200, page("Error", f"<p>ERROR: cambios no guardados. El cliente {html.escape(cid)} no existe</p>"))
            return s.out(200, page("Guardado", f'<p>Cambios guardados: {c["nombre"]}, teléfono {html.escape(c["telefono"])}</p>'))
        return s.out(404, page("404", "no existe"))


reset()
server = http.server.ThreadingHTTPServer(("127.0.0.1", 8770), H)
server.daemon_threads = True
try:
    server.serve_forever()
except KeyboardInterrupt:
    pass
