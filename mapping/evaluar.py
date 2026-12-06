#!/usr/bin/env python3
"""Compara decisiones_por_request.json (salida de mapper.py) con etiquetas.json (ground truth).
Uso: python3 evaluar.py capture_dir/decisiones_por_request.json dataset/etiquetas.json
Lo que el mapper descartó en el filtro determinista cuenta como 'no crítica'."""
import json, sys
pred = {r["index"]: r for r in json.load(open(sys.argv[1]))}
gold = json.load(open(sys.argv[2]))["etiquetas"]
tp = fp = fn = tn = 0
errores = []
for g in gold:
    p = pred.get(g["index"], {"critical": False, "role": "filtrada"})
    if g["critical"] and p["critical"]: tp += 1
    elif not g["critical"] and p["critical"]: fp += 1; errores.append(("FALSO POSITIVO", g, p))
    elif g["critical"] and not p["critical"]: fn += 1; errores.append(("SE PERDIÓ", g, p))
    else: tn += 1
prec = tp / (tp + fp) if tp + fp else 0
rec = tp / (tp + fn) if tp + fn else 0
print(f"{len(gold)} requests | críticas reales {tp+fn} | predichas {tp+fp}")
print(f"precisión {prec:.2f}  recall {rec:.2f}  (tp={tp} fp={fp} fn={fn} tn={tn})")
for tipo, g, p in errores:
    print(f"- {tipo}: #{g['index']} {g['method']} {g['url'][-55:]} | real={g['role']}/{g['business_action']} pred={p['role']}")
