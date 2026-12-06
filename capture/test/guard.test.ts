// The final-action rules on their own: verbs as buttons say them, action URLs, confirmations and the default-deny for submits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isFinal, finalUrl, verdict, isSafeSubmit, type TargetInfo } from '../src/guard.ts';

const T = (o: Partial<TargetInfo>): TargetInfo => ({ label: '', context: '', dialog: false, submit: false, href: '', action: '', kind: 'button', ...o });

test('guard: commitment verbs in any form a button uses; nouns, participles and adjectives are not actions', () => {
  for (const s of ['Anular boleta', 'Eliminar', 'Generar Boleta', 'Grabar', 'Registrar', 'Finalizar trámite', 'Envía', 'EMITIR', 'Firmar y Enviar',
    'Acepto los términos', 'Pagar', 'Confirme', 'Borrar', 'Guardar', 'Postular', 'Ofertar', 'Publicar', 'Transferir', 'Submit', 'Sign', 'Delete', 'Pay now'])
    assert.ok(isFinal(s), `${s} should be final`);
  for (const s of ['Consultar boletas emitidas', 'Mis pagos', 'Página 2', 'Publicaciones', 'Firma electrónica', 'Oferta técnica', 'Compra Pública',
    'Buscar', 'Vista previa', 'Borrador', 'Registro de compras', 'Envío', 'Generación'])
    assert.ok(!isFinal(s), `${s} should not be final`);
});

test('guard: action URLs of legacy portals (GET actions) are final; ordinary routes are not', () => {
  for (const u of ['/tramite?accion=anular&id=5', 'https://x.cl/boleta/EmitirBoleta.aspx', '/doc.do?cmd=firmar', '/api/orden/eliminar', '/x?op=Enviar'])
    assert.ok(finalUrl(u), `${u} should be final`);
  for (const u of ['/BuscarLicitacion/Home/Buscar', '/publicaciones/lista?modo=consulta', 'javascript:void(0)', '/boletas/emitidas?accion=consultar', '/firma/info', ''])
    assert.equal(finalUrl(u), null, u);
});

test('guard: confirmations, default-deny submits, safe submits', () => {
  assert.ok(verdict(T({ label: 'Sí', context: '¿Está seguro que desea emitir la boleta?', dialog: true }), false));
  assert.ok(verdict(T({ label: 'Aceptar', context: '¿Desea continuar?' }), false), 'Aceptar is final by itself');
  assert.equal(verdict(T({ label: 'Sí', context: '¿Desea ver el detalle de la licitación?', dialog: true }), false), null);
  assert.ok(verdict(T({ label: 'Sí', context: '¿Desea ver el detalle?', dialog: true }), true), 'right after a blocked attempt, any "Sí" is blocked');
  assert.ok(verdict(T({ label: 'Continuar', context: 'Va a emitir la boleta. ¿Continuar?', dialog: true }), false));
  assert.equal(verdict(T({ label: 'Continuar', context: 'Paso 1 de 3' }), false), null);
  assert.ok(verdict(T({ label: 'Agregar ítem', submit: true }), false), 'a submit that is not a search, preview or next step is blocked by default');
  assert.ok(verdict(T({ label: '', submit: true }), false), 'a submit with no label is blocked');
  for (const l of ['Buscar', 'Vista previa', 'Siguiente >', 'Consultar', 'Filtrar']) assert.equal(verdict(T({ label: l, submit: true }), false), null, l);
  assert.ok(verdict(T({ label: 'Continuar', submit: true, action: 'https://x.cl/boleta/emitir' }), false), 'the form action says what the submit does');
  assert.ok(verdict(T({ label: 'Ver', href: 'https://x.cl/t?accion=eliminar&id=3', kind: 'a' }), false));
  assert.ok(!isSafeSubmit('Buscar y enviar'));
});
