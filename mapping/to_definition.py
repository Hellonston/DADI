#!/usr/bin/env python3
"""mapping.json (salida de mapper.py) -> integration definition v2 del equipo (docs/03-integration-definition.md)
+ replay.json (lo que ejecuta dadi-run).

Cada acción de negocio crítica pasa a ser una `operation`. `effect` sale del verbo que decidió Jev
(create/update/delete -> write; read -> read). El login no es una operation: lo hace el runner con la credencial.

inputSchema: solo los campos que la persona escribió (tipo "parametro" del mapper), con el nombre de su etiqueta
visible. Los combos con opciones fijas van como enum con el texto que ve la persona (dadi-run lo traduce al valor).
En escrituras, los campos que siempre se llenaron son required. Lo demás (ViewState, tokens, ids que vienen de
respuestas anteriores, botones) lo resuelve dadi-run solo.

Por qué transport "cli" y no "http": el transport http del host manda JSON en el body, no manda query string en
GET, no maneja cookies de sesión ni formularios urlencoded/ViewState, y exige https. Un sitio legacy necesita todo eso.
La credencial llega como DADI_<SITIO>_SECRET con el formato "usuario:clave".

Uso: python3 to_definition.py <capture_dir>   (lee mapping.json, escribe integration_definition.json y replay.json)
"""
import json, os, re, sys, unicodedata
from datetime import date
from urllib.parse import urlsplit

WRITE_VERBS = {"create", "update", "delete"}
SVG = ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><title>Legacy</title>'
       '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9h10M7 13h6"/></svg>')


def slug(text, maxlen=60):
    t = unicodedata.normalize("NFKD", text or "").encode("ascii", "ignore").decode().lower()
    t = re.sub(r"^(intenci[oó]n|intencion):\s*", "", t)
    t = re.sub(r"\(.*?\)", "", t)
    t = re.sub(r"[^a-z0-9]+", "_", t).strip("_")
    return (t or "op")[:maxlen].strip("_")


def clean_field(name):
    """ctl00$cph$txtRutCliente -> txtRutCliente ; frmMain:txtRut -> txtRut ; items[0].sku -> sku"""
    base = re.split(r"[$:.]", name)[-1]
    base = re.sub(r"\[\d+\]", "", base)
    base = re.sub(r"_input$", "", base)
    return re.sub(r"[^A-Za-z0-9_]", "_", base) or "campo"


def prop_name(f):
    if f.get("label") and len(slug(f["label"], 40)) >= 2:
        return slug(f["label"], 40)
    if f["donde"] == "path":
        return slug(f["campo"], 40)
    return clean_field(f["campo"])


def json_type(v):
    if isinstance(v, bool):
        return "boolean"
    if isinstance(v, int):
        return "integer"
    if isinstance(v, float):
        return "number"
    return "string"


def enum_for(f, samples, drop_empty=False):
    opts = [o for o in f.get("opciones") or [] if o.get("valor") is not None and not (drop_empty and o.get("valor") == "")]
    if not opts or len(opts) > 100:
        return None
    values = {o["valor"] for o in opts}
    if any(str(s) not in values for s in samples if s not in (None, "")):
        return None   # combo dependiente: sus opciones cambian según otro campo, no se fija
    labels = [o["texto"] or o["valor"] for o in opts]
    if len(set(labels)) == len(labels) and all(labels):
        return labels
    return [o["valor"] for o in opts]


def build(mapping):
    site = mapping["site"]
    host = site.split(":")[0]
    sid = slug(site.replace(".", "-").replace(":", "-"), 100).replace("_", "-")[:128]
    origin_https = f"https://{site}"
    real_origin = mapping.get("origin") or origin_https
    ops, replay, caps = {}, {}, []
    for name, act in mapping["acciones"].items():
        steps = [s for s in act["pasos"] if s["role"] != "auth"]
        if not steps or all(s["role"] in ("noise", "ui_support") for s in steps):
            continue
        effect = "write" if act["verbo"] in WRITE_VERBS or any(s["verb"] in WRITE_VERBS for s in steps) else "read"
        opname = slug(name)
        while opname in ops:
            opname += "_2"
        # 1) agrupar campos parámetro: el mismo campo en varios pasos, o dos campos que en todas las pasadas
        #    llevan el mismo valor (p. ej. el RUT que va al servicio JSON y al formulario), son un solo input
        groups = []
        for i, st in enumerate(steps):
            for key, f in st["campos"].items():
                if f["tipo"] != "parametro":
                    continue
                vals = [str(x) for x in (f.get("valores") or [f.get("muestra")])]
                g = next((g for g in groups if (f["donde"], f["campo"]) in g["raw"]), None)
                if g is None:
                    g = next((g for g in groups if g["vals"] == vals and (len(vals) >= 2 or len(vals[0]) >= 6)
                              and vals[0] not in ("", "None")), None)
                if g is None:
                    g = {"raw": set(), "vals": vals, "fields": [], "targets": []}
                    groups.append(g)
                g["raw"].add((f["donde"], f["campo"]))
                g["fields"].append((st, f))
                g["targets"].append([i, key])
        # 2) nombre (la etiqueta visible manda), tipo, enum y si es obligatorio
        props, inputs = {}, {}
        for g in groups:
            st0, f0 = next(((st, f) for st, f in g["fields"] if f.get("label")), g["fields"][0])
            prop = prop_name(f0)
            while prop in props:
                prop += "_2"
            samples = [x for x in (f0.get("valores") or [f0.get("muestra")])]
            sch = {"type": json_type(f0.get("muestra")) if f0["donde"] == "body" and st0.get("body_kind") == "json" else "string"}
            sel = next((f for _, f in g["fields"] if f.get("opciones")), None)
            if sel:
                en = enum_for(sel, sel.get("valores") or [sel.get("muestra")], drop_empty=effect == "write")
                if en:
                    sch["enum"] = en
            props[prop] = sch
            always = all(x not in (None, "", "None") for x in samples)
            key_like = any(f["donde"] == "path" or f.get("origen") == "respuesta_anterior" for _, f in g["fields"])
            inputs[prop] = {"campo": f0["campo"], "donde": f0["donde"], "label": f0.get("label") or "", "targets": g["targets"],
                            "muestra": f0.get("muestra"), "valores": f0.get("valores"), "opciones": (sel or {}).get("opciones"),
                            "control": (sel or f0).get("control"),
                            "requerido": (always and effect == "write") or (key_like and always)}
        required = sorted(p for p, v in inputs.items() if v["requerido"])
        cap = re.sub(r"[^a-z0-9_.]", "_", f"{slug(name.split()[-1] if name.split() else 'portal', 40)}.{effect}")
        caps.append(cap)
        schema = {"type": "object", "properties": props, "additionalProperties": False}
        if required:
            schema["required"] = required
        ops[opname] = {
            "args": ["run", "--site", sid, "--op", opname],
            "stdin": "json",
            "effect": effect,
            "capability": cap,
            "inputSchema": schema,
            "outputSchema": {"type": "object", "properties": {}, "additionalProperties": True},
        }
        replay[opname] = {"accion": name, "effect": effect, "verbo": act["verbo"], "uso_pct": act.get("uso_pct"), "inputs": inputs,
                          "pasos": [{**{k: s.get(k) for k in ("har_index", "method", "path_template", "content_type", "body_kind",
                                                              "headers", "pagina", "campos", "status", "respuesta")},
                                     "url": s.get("url_grabada") or s["url"]} for s in steps]}
    # formularios de escritura que el explorador vio pero no envió (modo seguro): también son operations write
    for f in mapping.get("formularios_sin_ejecutar") or []:
        label = (f.get("submits") or [f.get("id") or "enviar"])[0]
        opname = slug(f"{label} {urlsplit(f['action']).path}")
        if opname in ops:
            continue
        props, inputs = {}, {}
        for fld in f["fields"]:
            if fld["name"] and fld["type"] not in ("submit", "button", "image", "reset", "password", "file"):
                p = slug(fld.get("label") or "", 40) or clean_field(fld["name"])
                props[p] = {"type": "string"}
                inputs[p] = {"campo": fld["name"], "donde": "form", "label": fld.get("label") or "", "targets": [], "muestra": None}
        cap = re.sub(r"[^a-z0-9_.]", "_", f"{slug(label, 40)}.write")
        caps.append(cap)
        ops[opname] = {"args": ["run", "--site", sid, "--op", opname], "stdin": "json", "effect": "write", "capability": cap,
                       "inputSchema": {"type": "object", "properties": props, "additionalProperties": False},
                       "outputSchema": {"type": "object", "properties": {}, "additionalProperties": True}}
        replay[opname] = {"accion": f"{label} ({f.get('page_title')})", "effect": "write", "verbo": "write", "sin_verificar": True,
                          "formulario": {"pagina": f["page"], "method": f["method"], "action": f["action"], "boton": label},
                          "inputs": inputs, "pasos": []}
    if not ops:
        raise SystemExit("El mapping no tiene acciones de negocio para convertir en operations.")
    reads = [k for k, v in ops.items() if v["effect"] == "read" and not v["inputSchema"].get("required")]
    if not reads:  # el probe debe ser un read sin inputs obligatorios: uno mínimo que solo valida la sesión
        ops["verificar_sesion"] = {"args": ["run", "--site", sid, "--op", "verificar_sesion"], "stdin": "json", "effect": "read",
                                   "capability": "session.read",
                                   "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
                                   "outputSchema": {"type": "object", "properties": {}, "additionalProperties": True}}
        replay["verificar_sesion"] = {"accion": "verificar sesión", "effect": "read", "verbo": "read", "inputs": {}, "pasos": []}
        caps.append("session.read")
        reads = ["verificar_sesion"]
    def descarga(k):   # el probe no debería bajar archivos
        pasos = replay[k].get("pasos") or []
        mime = ((pasos[-1].get("respuesta") or {}).get("mime") or "") if pasos else ""
        return bool(re.search(r"pdf|excel|spreadsheet|csv|octet-stream|zip|msword", mime))
    probe_op = min(reads, key=lambda k: (descarga(k), len(ops[k]["inputSchema"]["properties"]), -(replay[k].get("uso_pct") or 0)))
    env = "DADI_" + re.sub(r"[^A-Z0-9]", "_", host.split(".")[0].upper())[:40] + "_SECRET"
    if not re.match(r"^[A-Z]", env[5:]):
        env = "DADI_PORTAL_SECRET"
    definition = {
        "version": 2,
        "id": sid,
        "revision": date.today().isoformat(),
        "name": f"{site} (legacy, mapeado por DADI)",
        "category": "Legacy",
        "svg": SVG,
        "source": {"docsUrl": origin_https, "sourceUrl": origin_https,
                   "version": f"Mapeado por DADI desde network requests, {date.today().isoformat()}, decidido por {mapping.get('decided_by')}"},
        "origins": [origin_https],
        "auth": {"type": "bearer", "vaultRef": f"{sid[:100]}.login"},
        "transport": {"kind": "cli", "command": "dadi-run", "credentialEnv": env},
        "setup": {"label": f"Usuario y clave de {site} (formato usuario:clave)"[:100], "guideUrl": origin_https,
                  "permissions": [f"{v['effect']}: {k}" for k, v in list(ops.items())[:50]]},
        "probe": {"operation": probe_op, "input": {}, "cost": "Gratis: inicia sesión en el portal y hace una consulta de solo lectura"},
        "capabilities": sorted(set(caps)),
        "operations": ops,
    }
    return definition, {"version": 2, "site": site, "origin": real_origin, "id": sid, "credentialEnv": env,
                        "decided_by": mapping.get("decided_by"), "login": mapping.get("login"), "operations": replay}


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
