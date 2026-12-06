import assert from 'node:assert/strict';
import { liveDesigner, modelId } from './src/build/agent.mjs';
import { createCatalog } from './src/catalog/catalog.mjs';
import { evaluateProposal } from './src/build/build.mjs';
import { fixture } from './fixtures/application/mapping.mjs';
import { createPortal } from './fixtures/application/portal.mjs';
import { launchBrowser } from './fixtures/application/oracle.mjs';

const design = liveDesigner();
const browser = await launchBrowser();
const portal = await createPortal();
const entries = [];
try {
  for (const [scenario, expected] of Object.entries({ submit: 'verified', wrong: 'binding_mismatch', partial: 'insufficient_evidence', read: 'verified' })) {
    const mapping = fixture(scenario);
    const report = await evaluateProposal(mapping, await design(structuredClone(mapping)), portal, browser);
    console.log(JSON.stringify({ modelId, effort: 'low', scenario, proposed: report.draft.decision, actual: report.decision, name: report.draft.name, question: report.draft.question, checks: report.checks }));
    assert.equal(report.decision, expected);
    assert.equal(report.draft.decision, scenario === 'partial' ? 'ask_mapping' : 'candidate');
    if (report.entry) entries.push(report.entry);
    if (scenario === 'partial') assert.ok(report.draft.question.trim());
  }
} catch (error) {
  await portal.close();
  throw error;
} finally { await browser.close(); }
if (process.argv.includes('--serve')) {
  const catalog = await createCatalog(portal.url, entries);
  console.log('Portal:', portal.url, 'Catalog:', catalog.url + '/openapi.json', 'MCP:', catalog.url + '/mcp');
  const stop = () => Promise.all([catalog.close(), portal.close()]);
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
} else { await portal.close(); }
