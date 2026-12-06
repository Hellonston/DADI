import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildHandoff } from './src/build/handoff-build.mjs';
import { createVerifiedCatalog } from './src/catalog/catalog.mjs';

const [dir, ownerFile, mode, supplementalCapture] = process.argv.slice(2);
if (!dir) throw Error('Usage: node build-handoff.mjs <run-dir> [owners-module|-] [serve|review] [supplemental-har]');
const read = async file => JSON.parse(await readFile(join(dir,file),'utf8'));
const [handoff,replay,owners,archive,supplement] = await Promise.all([
  read('handoff.json'), read('replay.json'), ownerFile && ownerFile !== '-' ? import(pathToFileURL(resolve(ownerFile))) : {},
  read('network.har').catch(error => { if (error.code !== 'ENOENT') throw error; }),
  supplementalCapture ? JSON.parse(await readFile(resolve(supplementalCapture),'utf8')) : null
]);
const captureEntries = [...(archive?.log?.entries ?? []),...(supplement?.log?.entries ?? [])];
const results = await buildHandoff(handoff,replay,{...owners,captureEntries});
const report = results.map(({entry,...result}) => result);
await writeFile(join(dir,'builder-review.json'),JSON.stringify(report,null,2) + '\n');
for (const {key,decision,question,reason} of report)
  console.log(`${key.actionId} r${key.revision}: ${decision}${question || reason ? ' — ' + (question || reason) : ''}`);
if (mode === 'serve' && results.some(result => result.decision === 'verified')) {
  const catalog = await createVerifiedCatalog(handoff.origin,results, {context:owners.context});
  console.log('Verified catalog: ' + catalog.url + '/catalog');
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal, () => void catalog.close());
}
