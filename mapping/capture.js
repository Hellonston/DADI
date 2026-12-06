// DADI mapping: captura HAR + log de acciones de la persona (clicks, submits, inputs).
// Uso: node capture.js <url> [outDir] [--headless] [--script=flujo.js] [--repeat=2]
//   Sin --script se abre el navegador y tú haces el trabajo; cierra la ventana para terminar.
//   Marca intenciones de negocio desde la consola del navegador: __dadiMark("crear orden")
//   --repeat=2 corre el flujo dos veces con inputs distintos (el flujo recibe {run}); el mapper compara
//   las dos pasadas para separar parámetros de constantes.
//   La clave de DADI_PASS se borra del HAR al terminar.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const url = args.find(a => !a.startsWith('--'));
const outDir = args.filter(a => !a.startsWith('--'))[1] || 'capture';
const headless = args.includes('--headless');
const scriptArg = args.find(a => a.startsWith('--script='));
const repeat = parseInt((args.find(a => a.startsWith('--repeat=')) || '--repeat=1').split('=')[1], 10);
const { scrubHar } = require('./scrub');
if (!url) { console.error('uso: node capture.js <url> [outDir] [--headless] [--script=flujo.js]'); process.exit(1); }
fs.mkdirSync(outDir, { recursive: true });

const actionsFile = path.join(outDir, 'actions.jsonl');
fs.writeFileSync(actionsFile, '');
const log = a => fs.appendFileSync(actionsFile, JSON.stringify(a) + '\n');

const { INIT } = require('./instrument');

(async () => {
  const browser = await chromium.launch({ headless });
  const context = await browser.newContext({ recordHar: { path: path.join(outDir, 'network.har'), content: 'embed' } });
  await context.exposeBinding('__dadiLog', (_src, a) => log(a));
  await context.addInitScript(INIT);
  context.on('page', p => p.on('framenavigated', f => { if (f === p.mainFrame()) log({ kind: 'navigate', t: Date.now(), page: f.url() }); }));
  const page = await context.newPage();
  log({ kind: 'start', t: Date.now(), page: url });
  await page.goto(url);
  if (scriptArg) {
    const flow = require(path.resolve(scriptArg.split('=')[1]));
    for (let run = 0; run < repeat; run++) {
      if (run) await page.goto(url);
      await flow(page, intent => log({ kind: 'intent', t: Date.now(), intent }), { run, repeat });
    }
  } else {
    console.log('Haz el trabajo en el navegador. Cierra la ventana para terminar.');
    await new Promise(r => page.on('close', r));
  }
  await context.close();
  await browser.close();
  const n = scrubHar(path.join(outDir, 'network.har'));
  console.log('listo:', outDir, n ? `(${n} apariciones de la clave borradas del HAR)` : '');
})();
