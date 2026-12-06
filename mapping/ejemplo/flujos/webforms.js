// Jornada de un operador en el SGT (WebForms), como la haría una persona o el agente CUA, una vez.
// Es "lo que la persona hace", no código del mapping: el mapper no sabe nada de este sitio.
// node capture.js http://127.0.0.1:8771/SGT/Login.aspx cap_wf --headless --script=ejemplo/flujos/webforms.js --repeat=2
const DATOS = [
  { estado: 'Emitida', rut: '76.111.222-3', region: '13', comuna: 'Providencia', bultos: '4', peso: '80.5', desc: 'Cajas de cerámica', nuevo: 'En tránsito', motivo: 'RUT del destinatario mal ingresado' },
  { estado: 'En tránsito', rut: '78.555.666-7', region: '08', comuna: 'Concepción', bultos: '12', peso: '310', desc: 'Sacos de fertilizante', nuevo: 'Entregada', motivo: 'Cliente canceló el despacho' },
];
const C = n => `[name="ctl00$cph$${n}"]`;

module.exports = async (page, mark, { run }) => {
  const d = DATOS[run % DATOS.length];
  const settle = () => page.waitForLoadState('networkidle').catch(() => {});
  if (await page.locator(C('txtClave')).count()) {
    mark('iniciar sesión');
    await page.fill(C('txtUsuario'), process.env.DADI_USER || 'operador');
    await page.fill(C('txtClave'), process.env.DADI_PASS || 'sgt2026');
    await Promise.all([page.waitForNavigation(), page.click(C('btnIngresar'))]);
  }
  await page.waitForTimeout(2600);  // el polling de notificaciones corre mientras la persona mira

  mark('buscar guía');
  await page.click('text=Buscar guías'); await settle();
  await page.selectOption(C('ddlEstado'), d.estado);
  await Promise.all([page.waitForNavigation(), page.click(C('btnBuscar'))]);

  mark('ver detalle de guía');
  await Promise.all([page.waitForNavigation(), page.click('#ctl00_cph_gvGuias tr:nth-child(2) a')]);
  await page.waitForTimeout(400);

  mark('crear guía de despacho');
  await page.click('text=Nueva guía'); await settle();
  await page.fill(C('txtRutCliente'), d.rut);
  await page.press(C('txtRutCliente'), 'Tab');            // dispara buscar cliente por RUT (.asmx)
  await page.waitForTimeout(500);
  await Promise.all([page.waitForNavigation(), page.selectOption(C('ddlRegion'), d.region)]);  // postback del combo
  await page.selectOption(C('ddlComuna'), d.comuna);
  await page.fill(C('txtBultos'), d.bultos);
  await page.fill(C('txtPeso'), d.peso);
  await page.fill(C('txtDescripcion'), d.desc);
  await Promise.all([page.waitForNavigation(), page.click(C('btnGuardar'))]);
  await page.waitForTimeout(300);

  mark('cambiar estado de guía');
  await page.selectOption(C('ddlNuevoEstado'), d.nuevo);
  await Promise.all([page.waitForNavigation(), page.click(C('btnCambiarEstado'))]);

  mark('imprimir guía');
  const href = await page.getAttribute('#ctl00_cph_lnkImprimir', 'href');
  await page.evaluate(h => fetch(h).then(r => r.blob()), href);  // abre el PDF
  await page.waitForTimeout(300);

  mark('anular guía');
  await Promise.all([page.waitForNavigation(), page.click('#ctl00_cph_lnkAnular')]);   // abre el panel (postback)
  await page.fill(C('txtMotivo'), d.motivo);
  await Promise.all([page.waitForNavigation(), page.click(C('btnConfirmarAnulacion'))]);

  mark('exportar reporte de guías');
  await page.click('text=Buscar guías'); await settle();
  await Promise.all([page.waitForEvent('download').catch(() => null), page.click(C('btnExportar'))]);
  await page.waitForTimeout(500);
};
