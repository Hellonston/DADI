# Trabajo real: operador(a) de digitación de guías de despacho

**Empresa**: transportista de carga terrestre (sucursal Santiago).
**Sistema**: portal interno "SGT" en ASP.NET WebForms (IIS 8.5, .NET 4.0), sin API. Todo es `POST` a la misma `.aspx` con `__VIEWSTATE`, `__EVENTTARGET` y `__EVENTVALIDATION`; algunos combos usan UpdatePanel (`X-MicrosoftAjax: Delta=true`) y hay un par de servicios `.asmx`/`.ashx` que devuelven JSON.

**Lo que hace en una jornada** (lo que el equipo sabe de antemano, sin mirar la red):
1. Inicia sesión.
2. Recibe por correo una Orden de Transporte (OT) y la busca por número.
3. Abre el detalle de la OT (origen, destino, bultos, peso, RUT del cliente).
4. Crea una guía de despacho desde la OT: busca el cliente por RUT, elige región y comuna de destino, consulta la tarifa.
5. Agrega los ítems de carga (descripción, bultos, peso), corrige uno y borra otro mal ingresado.
6. Adjunta la orden de compra escaneada (PDF).
7. Guarda la guía (el sistema asigna un folio) y la imprime en PDF.
8. Cuando el camión retira, cambia el estado de la guía a "En tránsito".
9. Anula una guía del día anterior que tenía mal el RUT del destinatario (con motivo).
10. Exporta a Excel las guías del día para el supervisor.
11. Cierra sesión.

**Acciones de negocio** (lista para `--actions` / preguntas `choice` de Jev):
iniciar sesión, buscar orden de transporte, ver detalle de orden de transporte, buscar cliente por RUT, consultar tarifa, agregar ítem a la guía, editar ítem de la guía, eliminar ítem de la guía, adjuntar documento, crear guía de despacho, imprimir guía, cambiar estado de guía, buscar guía, ver detalle de guía, anular guía, exportar reporte de guías, cerrar sesión
