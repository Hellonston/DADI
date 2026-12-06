# Mapping generalista: de network requests a acciones de negocio

Etapa entre CUA-GUI y Build/Catalog. Entrada: el HAR de una jornada (más, si existe, el log de clicks de `capture.js`) y la descripción del trabajo de la persona. Salida: `mapping.json` (PoData) con las acciones de negocio, su verbo real, los pasos HTTP de cada una, sus dependencias y el % de uso para priorizar.

## Uso rápido: dale el link de un sitio legacy

```bash
cd mapping
npm install && npm run setup                 # una vez: Playwright + Chromium
export DADI_USER='usuario' DADI_PASS='clave' # opcional, si el sitio pide login (nunca en la línea de comandos)
export OPENROUTER_API_KEY=...                # opcional, activa Jev; sin key corre solo con reglas universales
./dadi map https://portal-legacy.ejemplo.cl \
   --tarea "Operador que ingresa pedidos y consulta clientes" \
   --acciones "buscar cliente,ver cliente,crear pedido"   # opcional
```

Opciones: `--max-pages=20`, `--login-url=URL` (si el login está en otra página), `--headed` (ver el navegador), `--allow-writes` (también envía formularios que escriben; solo en sitios de prueba), `--out=dir`.

Qué hace `explore.js` (genérico, no sabe nada del sitio):
- Si hay `DADI_USER`/`DADI_PASS`, busca el formulario con campo de contraseña y entra.
- Recorre en anchura los links del mismo sitio, hasta `--max-pages`. Nunca abre links de salir, eliminar, borrar o anular, ni descarga archivos.
- En cada página inventaría los formularios. Envía con datos de prueba solo los seguros (GET o de búsqueda). Los que escriben (POST de crear, guardar, etc.) quedan en `forms.json` como acciones detectadas, sin enviar.
- Graba `network.har` y `actions.jsonl` (qué página o formulario estaba explorando en cada momento), y se lo pasa a `mapper.py`.

Resultado en `runs/<sitio>_<hora>/`:
- **`integration_definition.json`**: la salida final, en el formato v2 de la base del equipo (`research-code-daniel/docs/03-integration-definition.md`). Cada acción de negocio crítica es una `operation`; `effect` sale del verbo que decide Jev (create/update/delete = `write`, read = `read`); los formularios de escritura detectados y no enviados también entran como `write`. Se valida al final con el validador real del equipo (`validator/`, copia de `definition.mjs` y `validation.mjs`).
- `replay.json`: los pasos HTTP de cada operation (método, URL, body, dependencias), para el runner.
- `mapping.json` (PoData), `report.md`, `forms.json`, `network.har`.

Por qué `transport: cli` (`dadi-run`) y no `http`: el transport http del host manda el input como JSON, no manda query string en GET, no maneja cookies de sesión ni formularios urlencoded/ViewState, y exige https. Un portal legacy necesita todo eso. Cada operation llama a `dadi-run run --site <id> --op <op>` con el input por stdin; la credencial llega en `DADI_<SITIO>_SECRET` como `usuario:clave`. **`dadi-run` todavía no existe**: es la etapa de Build (repetir los pasos de `replay.json`).

Para mapear escrituras reales (crear, editar, anular) en un sitio de verdad, lo correcto es que una persona o el agente CUA haga el trabajo con `capture.js` (graba lo mismo mientras alguien opera), porque el explorador automático no debe escribir en sistemas reales.

## dadi-run: ejecutar las operaciones mapeadas (etapa Build)

`dadi-run` repite por HTTP lo que el Mapping dejó en `replay.json`, como lo haría el navegador, y devuelve JSON. Es el `command` del transport `cli` de la integration definition.

```bash
./dadi-run install runs/<sitio>_<hora>          # deja replay.json en sites/<id>/
export DADI_PORTAL_SECRET='usuario:clave'        # el nombre exacto sale en credentialEnv
echo '{"estado":"Emitida"}' | ./dadi-run run --site <id> --op buscar_guia
./dadi-run list                                  # operaciones e inputs de cada sitio
./dadi-run verify --site <id> [--allow-writes]   # repite cada operación con los valores grabados
ln -s "$PWD/dadi-run" /usr/local/bin/dadi-run    # para que Harness lo encuentre en el PATH
```

Lo que resuelve solo, con reglas universales: login y cookies (y vuelve a entrar si la sesión expira), estado de página fresco antes de cada POST (`__VIEWSTATE`, `__EVENTVALIDATION`, `javax.faces.ViewState`, csrf, sin nombres fijos), ids y tokens que salen de respuestas anteriores, timestamps anti-caché, y combos por su texto visible ("Metropolitana" -> valor de la opción). Si el replay HTTP falla, repite la operación en un navegador real llenando los mismos campos (`DADI_FORCE_BROWSER=1` lo fuerza).

Cada campo de cada paso queda clasificado en `replay.json`: `parametro` (lo escribe la persona; pasa al inputSchema con el nombre de su etiqueta visible y, si es un combo fijo, con `enum`), `estado_pagina`, `dependencia`, `sesion`, `boton`, `constante`, `timestamp` o `secreto`. Con dos pasadas de inputs distintos (`capture.js --repeat=2`) la variación entre pasadas confirma qué es parámetro.

Portal de prueba vivo, estilo ASP.NET WebForms con ViewState firmado y EventValidation de verdad: `python3 ejemplo/portales/webforms.py` (usuario `operador`, clave `sgt2026`), con el flujo del operador en `ejemplo/flujos/webforms.js`.

Las contraseñas nunca quedan en los artefactos: `capture.js` y `explore.js` las borran del HAR y el mapper las enmascara por nombre de campo o por valor.

## Principio: nada específico del sitio en el código

El código solo tiene reglas que valen para cualquier sitio y stack. Todo lo que depende del sitio lo decide la **Decisions API (Jev)** de OpenRouter.

| Paso | Quién decide | Qué hace |
|---|---|---|
| 1. Reglas universales | código | Saca estáticos (por extensión o MIME), telemetría conocida, OPTIONS, terceros, 304 y polling (misma request repetida a intervalos regulares). |
| 2. Descripción compacta | código | Por request: método, URL con ids genéricos, body con tokens opacos recortados, respuesta resumida (JSON, texto visible del HTML/XML), request anterior y siguiente, click que la disparó. |
| 3. Decisión | **Jev** | Por request, 4 preguntas tipadas: `role` (choice), `critical` (noul), `verb` real (create/read/update/delete/auth/none, sin importar el método HTTP) y `business_action` (choice entre las acciones del trabajo). |
| 4. Dependencias | código | Si una request crítica usa un valor salido de otra respuesta (token, id, ViewState, input oculto, Set-Cookie, Location), esa otra también pasa a crítica. |
| 5. Catálogo | código | Agrupa pasos críticos consecutivos por acción y calcula `uso_pct` (veces que aparece / total) para priorizar herramientas. |

Así un POST a la misma URL en ASP.NET WebForms, JSF o PHP se separa por lo que hace realmente, sin reglas por framework.

## Uso

```bash
# capturar (o usar un HAR exportado de DevTools)
node capture.js https://portal.ejemplo.cl capture/

export OPENROUTER_API_KEY=...          # sin key corre la línea base (solo reglas HTTP)
python3 mapper.py capture/ --task-file tarea.md --actions "acción 1,acción 2,..."
python3 mapper.py capture/ ... --dump-jev jev.jsonl   # ver exactamente lo que se le manda a Jev
python3 evaluar.py capture/decisiones_por_request.json etiquetas.json
```

## Datasets de prueba (dos stacks distintos, mismo pipeline sin cambios)

| Dataset | Stack | Requests | Críticas reales | Línea base sin Jev |
|---|---|---|---|---|
| `dataset/` operador de guías de despacho | ASP.NET WebForms | 131 | 26 | precisión 0.68, recall 0.96 |
| `dataset2/` admisión de centro médico | JSF/PrimeFaces + PHP clásico + REST | 79 | 22 | precisión 0.55, recall 1.00 |

La línea base encuentra casi todo lo crítico (gracias a la clausura de dependencias), pero confunde los POST de interfaz (combos, autocompletar, abrir modales, seleccionar fila, polling con ViewState) con escrituras de negocio. Eso es justo lo que tiene que resolver Jev. `dataset2/ejemplo_llamada_jev.json` muestra una llamada real que haría el mapper.

Pendiente: correr con una `OPENROUTER_API_KEY` real y comparar contra la línea base. El formato de la llamada sigue la doc de OpenRouter y se probó contra un simulador del contrato.

## Archivos
- `to_definition.py`: mapping.json -> integration definition v2 + replay.json.
- `validator/`: validador del equipo (definition.mjs, validation.mjs) con un stub de `workers/validation.mjs` según docs/03.
- `dadi`: CLI `./dadi map <url>` (explorar + mapear).
- `explore.js`: explorador automático seguro.
- `instrument.js`: script que registra clicks, submits e intenciones en cada página.
- `capture.js`: Playwright, graba HAR + log de clicks/submits/intenciones.
- `mapper.py`: pipeline (solo librería estándar).
- `universal.py`: reglas universales compartidas por mapper y dadi-run (ruido e ids portados de har2sdk, MIT; ver NOTICE).
- `dadi-run`, `dadi_run.py`: runner de las operaciones.
- `evaluar.py`: precisión y recall contra etiquetas.
- `ejemplo/`: portales de juguete. `portal_php.py` (login demo/demo, listados, búsqueda, formularios de escritura, links de eliminar) sirve para probar `./dadi map http://127.0.0.1:8770/` sin internet.
