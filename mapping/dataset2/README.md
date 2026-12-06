# Dataset 2: jornada de admisión en un centro médico (otro stack)

- `jornada_admision.har`: lo crudo, HAR 1.2 (79 requests). Agenda en JSF/PrimeFaces (POST AJAX con `javax.faces.ViewState` a la misma `.xhtml`), caja en PHP clásico (`boleta.php?accion=...`, csrf en input oculto) y REST JSON para validar previsión.
- `etiquetas.json`: ground truth (22 críticas), aparte.
- `tarea_admision.md`: el trabajo y las acciones de negocio.
- `ejemplo_llamada_jev.json`: el body exacto que el mapper manda a Jev para una request ambigua (seleccionar fila de horas, que no reserva nada).
- `generar_dataset2.py`: regenera todo. Datos ficticios.

Trampas: autocompletar, combos, paginación, selección de fila y diálogos son POST AJAX igual que las escrituras; un `p:poll` cada 15 s; analytics de Hotjar y Sentry.
