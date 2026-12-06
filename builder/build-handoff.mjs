import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { buildHandoff } from './src/build/handoff-build.mjs';
import { createVerifiedCatalog } from './src/catalog/catalog.mjs';
import { verifyPublicTable } from './src/verification/public-table-evidence.mjs';

const [dir, ownerFile, mode, supplementalCapture, ...args] = process.argv.slice(2);
const usage = 'Usage: node build-handoff.mjs <run-dir> [owners-module|-] [serve|review] [supplemental-har|-] [--verify-public <action-id> <https-origin> [--probe-public] [--name-decider auto|openai|rules] [--task-file path] [--reuse-receipt path]]';
if (!dir || (args.length && (args[0] !== '--verify-public' || args.length < 3 || ownerFile !== '-'))) throw Error(usage);
const [,actionId,origin,...namingArgs] = args;
const {values:options,positionals:names} = parseArgs({args:namingArgs,allowPositionals:true,options:{
  'name-decider':{type:'string',default:'auto'},'task-file':{type:'string'},'reuse-receipt':{type:'string'},'probe-public':{type:'boolean'}
}});
if (![0,2].includes(names.length) || !['auto','openai','rules'].includes(options['name-decider'])) throw Error(usage);
const [name,inputName] = names;
const read = async file => JSON.parse(await readFile(join(dir,file),'utf8'));
const [handoff,replay,owners,archive,supplement,task,previousReceipt] = await Promise.all([
  read('handoff.json'), read('replay.json'), ownerFile && ownerFile !== '-' ? import(pathToFileURL(resolve(ownerFile))) : {},
  read('network.har').catch(error => { if (error.code !== 'ENOENT') throw error; }),
  supplementalCapture && supplementalCapture !== '-' ? JSON.parse(await readFile(resolve(supplementalCapture),'utf8')) : null,
  options['task-file'] ? readFile(resolve(options['task-file']),'utf8') : '',
  options['reuse-receipt'] ? JSON.parse(await readFile(resolve(options['reuse-receipt']),'utf8')) : null
]);
const captureEntries = [...(archive?.log?.entries ?? []),...(supplement?.log?.entries ?? [])];
const selected = actionId && handoff.actions.find(action => action.action_id === actionId);
if (actionId && !selected) throw Error('The selected public action is not in this handoff');
const results = await buildHandoff({...handoff,actions:handoff.actions.filter(action => action !== selected)},replay,{...owners,captureEntries});
if (selected) {
  const {result,receipt} = await verifyPublicTable({handoff,replay,action:selected,archive:archive?.log?.entries,
    captureEntries,origin,name,inputName,task,nameMode:options['name-decider'],previousReceipt,probePublic:options['probe-public']});
  if (receipt) {
    const filename = 'public-read-' + result.evidence?.mappingDigest + '.json';
    if (result.decision === 'verified') {
      await writeFile(join(dir,filename),JSON.stringify(receipt,null,2) + '\n',{mode:0o600,flag:'wx'})
        .catch(error => { if (error.code !== 'EEXIST') throw error; });
      result.receipt = filename;
    }
  }
  results.splice(handoff.actions.indexOf(selected),0,result);
}
const report = results.map(({entry,...result}) => result);
await writeFile(join(dir,'builder-review.json'),JSON.stringify(report,null,2) + '\n');
for (const {key,decision,question,reason} of report)
  console.log(`${key.actionId} r${key.revision}: ${decision}${question || reason ? ' — ' + (question || reason) : ''}`);
if (mode === 'serve' && results.some(result => result.decision === 'verified')) {
  const catalog = await createVerifiedCatalog(handoff.origin,results, {context:owners.context});
  console.log('Verified catalog: ' + catalog.url + '/catalog');
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal, () => void catalog.close());
}
