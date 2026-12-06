import { simulatedDesigner, liveDesigner } from './src/build/agent.mjs';
import { createCompiledCatalog } from './src/catalog/catalog.mjs';
import { buildDemoCatalog } from './fixtures/application/demo-catalog.mjs';
import { launchBrowser } from './fixtures/application/oracle.mjs';
import { createPortal } from './fixtures/application/portal.mjs';

const live = process.argv.includes('--live');
const browser = await launchBrowser();
let results;
try {
  results = await buildDemoCatalog(live ? liveDesigner() : simulatedDesigner,browser);
} finally { await browser.close(); }
for (const result of results) console.log(result.key.actionId,result.decision,result.question ?? result.reason ?? '');
const entries = results.flatMap(result => result.entry ? [result.entry] : []);
if (!entries.length) throw Error('No action revision passed the builder');
const portal = await createPortal();
let catalog;
try { catalog = await createCompiledCatalog(portal.url, entries); }
catch (error) { await portal.close(); throw error; }
console.log('Designer:',live ? 'live GPT-6.2 Sol / low' : 'deterministic fixture');
console.log('Portal:',portal.url,'\nCatalog:',catalog.url + '/catalog','\nMCP:',catalog.url + '/mcp');
async function stop() { await Promise.all([catalog.close(),portal.close()]); }
process.once('SIGTERM',stop);
process.once('SIGINT',stop);
