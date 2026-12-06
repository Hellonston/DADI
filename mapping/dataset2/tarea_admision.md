# Trabajo real: ejecutiva de admisión de un centro médico

**Sistemas**: agenda médica en Java JSF/PrimeFaces (todo es POST AJAX a la misma `.xhtml` con `javax.faces.ViewState`), módulo de caja en PHP clásico (`boleta.php?accion=...`, token csrf en input oculto) y un servicio REST JSON para validar la previsión. Sin API pública. Datos ficticios.

**Lo que hace en una jornada**:
1. Inicia sesión.
2. Llega una paciente: la busca por RUT, abre su ficha y actualiza teléfono y correo.
3. Valida su previsión (FONASA/ISAPRE).
4. Le agenda una hora: elige especialidad y profesional, busca horas disponibles y reserva.
5. Atiende una llamada: reagenda una hora de otro paciente y cancela otra.
6. Cobra el copago en caja: emite la boleta y la imprime.
7. Registra a un paciente nuevo que no tenía ficha (validando su previsión).
8. Exporta la agenda del día para la jefa de admisión.
9. Cierra sesión.

**Acciones de negocio**:
iniciar sesión, buscar paciente, ver ficha de paciente, actualizar datos de paciente, validar previsión, buscar horas disponibles, agendar hora, ver reservas de paciente, reagendar hora, cancelar hora, emitir boleta, imprimir boleta, registrar paciente nuevo, exportar agenda del día, cerrar sesión
