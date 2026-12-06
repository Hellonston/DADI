#!/usr/bin/env python3
"""mapping.json (salida de mapper.py) -> integration definition v2 del equipo (docs/03-integration-definition.md).

Cada acción de negocio crítica pasa a ser una `operation`. `effect` sale del verbo que decidió Jev
(create/update/delete -> write; read -> read). Las acciones de sesión (login/logout) no son operations:
las resuelve el runner con la credencial.

Por qué transport "cli" y no "http": el transport http del host manda JSON en el body, no manda
query string en GET, no maneja cookies de sesión ni formularios urlencoded/ViewState, y exige https.
Un sitio legacy necesita todo eso, así que cada operation llama al runner `dadi-run`, que repite los
pasos HTTP mapeados (en replay.json) con la sesión del portal y entrega JSON por stdout.
La credencial llega como DADI_<SITIO>_SECRET con el formato "usuario:clave".

Uso: python3 to_definition.py <capture_dir>   (lee mapping.json, escribe integration_definition.json y replay.json)
"""
import json, os, re, sys, unicodedata
from datetime import date
from urllib.parse import urlsplit

WRITE_VERBS = {"create", "update", "delete"}
SKIP_ROLES = {"auth"}
OPAQUE = re.compile(r"^<token opaco")
SVG = ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><title>Legacy</title>'
       '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9h10M7 13h6"/></svg>')


def slug(text, maxlen=60):
    t = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode().lower()
    t = re.sub(r"^(intenci[oó]n|intencion):\s*", "", t)
    t = re.sub(r"[^a-z0-9]+", "_", t).strip("_")
    return (t or "op")[:maxlen]


def clean_field(name):
    """ctl00$cph$txtRutCliente -> txtRutCliente ; frmMain:txtRut -> txtRut ; items[0].sku -> sku"""
    base = re.split(r"[$:.]", name)[-1]
    base = re.sub(r"\[\d+\]", "", base)
    base = re.sub(r"_input$", "", base)
    return re.sub(r"[^A-Za-z0-9_]", "_", base) or "campo"


def json_type(v):
    if isinstance(v, bool):
        return "boolean"
    if isinstance(v, int):
        return "integer"
    if isinstance(v, float):
        return "number"
    if isinstance(v, str) and re.fullmatch(r"-?\d{1,9}", v):
        return "string"  # en formularios todo viaja como texto
    return "string"


FRAMEWORK = re.compile(r"^(__|javax\.faces|_csrf|csrf|token|authenticity_token|_token)", re.I)


def user_inputs(step):
    """Campos que vienen de la persona: no son tokens opacos, no vienen de una respuesta previa,
    no son plumbing del framework (__VIEWSTATE, javax.faces.*, csrf)."""
    dep_fields = {d["field"] for d in step["depends_on"]}
    out = {}
    body = step.get("body")
    if isinstance(body, dict):
        for k, v in body.items():
            if f"body.{k}" in dep_fields or FRAMEWORK.search(k) or (isinstance(v, str) and OPAQUE.match(v)):
                continue
            if isinstance(v, (dict, list)):
                continue
            if isinstance(v, str) and v == k:  # botones/fuentes JSF que se mandan con su propio nombre
                continue
            out[k] = v
    for q in step.get("query", []):
        if f"query.{q}" not in dep_fields:
            out.setdefault(q, None)
    return out


def build(mapping):
    site = mapping["site"]
    host = site.split(":")[0]
    sid = slug(host.replace(".", "-"), 100).replace("_", "-")[:128]
    origin = f"https://{host}"
    ops, replay, caps = {}, {}, []
    for name, act in mapping["acciones"].items():
        steps = [s for s in act["pasos"] if s["role"] not in SKIP_ROLES]
        if not steps or all(s["role"] in ("noise", "ui_support") for s in steps):
            continue
        effect = "write" if act["verbo"] in WRITE_VERBS or any(s["verb"] in WRITE_VERBS for s in steps) else "read"
        opname = slug(name)
        while opname in ops:
            opname += "_2"
        props, field_map = {}, {}
        for i, st in enumerate(steps):
            for raw, sample in user_inputs(st).items():
                prop = clean_field(raw)
                if prop in props and field_map[prop] != [i, raw]:
                    prop = f"{prop}_{i}"
                props[prop] = {"type": json_type(sample)}
                field_map[prop] = [i, raw]
        cap = f"{slug(name.split()[-1] if name.split() else 'portal', 40)}.{effect}"
        cap = re.sub(r"[^a-z0-9_.]", "_", cap)
        caps.append(cap)
        ops[opname] = {
            "args": ["run", "--site", sid, "--op", opname],
            "stdin": "json",
            "effect": effect,
            "capability": cap,
            "inputSchema": {"type": "object", "properties": props, "additionalProperties": False},
            "outputSchema": {"type": "object", "properties": {}, "additionalProperties": True},
        }
        replay[opname] = {"accion": name, "verbo": act["verbo"], "uso_pct": act.get("uso_pct"), "inputs": field_map,
                          "pasos": [{"method": s["method"], "url": s["url"], "query": s["query"], "body": s["body"],
                                     "depends_on": s["depends_on"], "har_index": s["har_index"]} for s in steps]}
    # formularios de escritura que el explorador vio pero no envió (modo seguro): también son operations write
    for f in mapping.get("formularios_sin_ejecutar") or []:
        label = (f.get("submits") or [f.get("id") or "enviar"])[0]
        opname = slug(f"{label} {urlsplit(f['action']).path}")
        if opname in ops:
            continue
        props = {}
        for fld in f["fields"]:
            if fld["name"] and fld["type"] not in ("submit", "button", "image", "reset", "password", "file"):
                props[clean_field(fld["name"])] = {"type": "string"}
        cap = re.sub(r"[^a-z0-9_.]", "_", f"{slug(label, 40)}.write")
        caps.append(cap)
        ops[opname] = {"args": ["run", "--site", sid, "--op", opname], "stdin": "json", "effect": "write", "capability": cap,
                       "inputSchema": {"type": "object", "properties": props, "additionalProperties": False},
                       "outputSchema": {"type": "object", "properties": {}, "additionalProperties": True}}
        replay[opname] = {"accion": f"{label} ({f.get('page_title')})", "verbo": "write", "sin_verificar": True,
                          "inputs": {clean_field(x["name"]): [1, x["name"]] for x in f["fields"] if x["name"]},
                          "pasos": [{"method": "GET", "url": f["page"], "nota": "trae inputs ocultos/tokens"},
                                    {"method": f["method"], "url": f["action"], "hidden_fields": f.get("hidden_fields", [])}]}
    if not ops:
        raise SystemExit("El mapping no tiene acciones de negocio para convertir en operations.")
    reads = [k for k, v in ops.items() if v["effect"] == "read"]
    if not reads:  # el probe debe ser un read: se agrega uno mínimo que solo valida la sesión
        ops["verificar_sesion"] = {"args": ["run", "--site", sid, "--op", "verificar_sesion"], "stdin": "json", "effect": "read",
                                   "capability": "session.read",
                                   "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
                                   "outputSchema": {"type": "object", "properties": {}, "additionalProperties": True}}
        caps.append("session.read")
        reads = ["verificar_sesion"]
    probe_op = min(reads, key=lambda k: len(ops[k]["inputSchema"]["properties"]))
    env = "DADI_" + re.sub(r"[^A-Z0-9]", "_", host.split(".")[0].upper())[:40] + "_SECRET"
    if not re.match(r"^[A-Z]", env[5:]):
        env = "DADI_PORTAL_SECRET"
    definition = {
        "version": 2,
        "id": sid,
        "revision": date.today().isoformat(),
        "name": f"{host} (legacy, mapeado por DADI)",
        "category": "Legacy",
        "svg": SVG,
        "source": {"docsUrl": origin, "sourceUrl": origin,
                   "version": f"Mapeado por DADI desde network requests, {date.today().isoformat()}, decidido por {mapping.get('decided_by')}"},
        "origins": [origin],
        "auth": {"type": "bearer", "vaultRef": f"{sid[:100]}.login"},
        "transport": {"kind": "cli", "command": "dadi-run", "credentialEnv": env},
        "setup": {"label": f"Usuario y clave de {host} (formato usuario:clave)", "guideUrl": origin,
                  "permissions": [f"{v['effect']}: {k}" for k, v in list(ops.items())[:50]]},
        "probe": {"operation": probe_op, "input": {}, "cost": "Gratis: inicia sesión en el portal y hace una consulta de solo lectura"},
        "capabilities": sorted(set(caps)),
        "operations": ops,
    }
    return definition, {"site": site, "id": sid, "credentialEnv": env, "operations": replay}


def main():
    d = sys.argv[1]
    mapping = json.load(open(os.path.join(d, "mapping.json"), encoding="utf-8"))
    definition, replay = build(mapping)
    json.dump(definition, open(os.path.join(d, "integration_definition.json"), "w", encoding="utf-8"), indent=2, ensure_ascii=False)
    json.dump(replay, open(os.path.join(d, "replay.json"), "w", encoding="utf-8"), indent=2, ensure_ascii=False)
    print(f"integration_definition.json: {len(definition['operations'])} operations "
          f"({sum(o['effect'] == 'write' for o in definition['operations'].values())} write), probe={definition['probe']['operation']}")


if __name__ == "__main__":
    main()
