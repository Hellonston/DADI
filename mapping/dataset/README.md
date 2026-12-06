# Dataset: jornada de un operador en un portal legacy

- `jornada_operador.har`: lo **crudo**. HAR 1.2 como lo exporta Chrome DevTools, 131 requests en orden cronológico. Sin etiquetas.
- `etiquetas.json`: ground truth por request (`index` = posición en `log.entries`): `critical`, `role` (business_write, business_read, auth, navigation, ui_support, noise) y `business_action`. 26 críticas: 18 de negocio, 3 de auth y 5 GET de páginas que hacen falta porque entregan el `__VIEWSTATE` del POST siguiente.
- `tarea_operador.md`: el trabajo de la persona y la lista de acciones de negocio.
- `generar_dataset.py`: regenera todo (seed fija). Los datos son ficticios.

Trampas que tiene a propósito: todo POST va a la misma URL y solo cambia `__EVENTTARGET`; postbacks de combos y de timer que parecen escrituras; el modal de anulación es un POST que no anula nada; el "editar" son dos POST (modo edición y actualizar); export y PDF vienen como descarga.

Evaluar:
```bash
mkdir cap && cp jornada_operador.har cap/network.har
python3 ../mapper.py cap --site intranet.transportes-ejemplo.cl \
  --actions "iniciar sesión,buscar orden de transporte,ver detalle de orden de transporte,buscar cliente por RUT,consultar tarifa,agregar ítem a la guía,editar ítem de la guía,eliminar ítem de la guía,adjuntar documento,crear guía de despacho,imprimir guía,cambiar estado de guía,buscar guía,ver detalle de guía,anular guía,exportar reporte de guías,cerrar sesión"
python3 ../evaluar.py cap/decisiones_por_request.json etiquetas.json
```
Línea base sin Jev (solo reglas universales): precisión 0.68, recall 0.96. Los errores son POST de interfaz que parecen escrituras: eso lo decide Jev.
