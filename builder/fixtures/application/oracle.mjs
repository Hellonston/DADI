import { invokeCatalog } from '../../src/catalog/catalog-client.mjs';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { isDeepStrictEqual } from 'node:util';
import { createCatalog } from '../../src/catalog/catalog.mjs';

// Owned by verification. These UI selectors and expected effects never enter the designer prompt.
const truths = {
  'local-cases/act_42/1': { mode: 'write', label: 'Submit' },
  'local-cases/act_17/1': { mode: 'read' }
};
export async function launchBrowser() {
  const executablePath = [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/chromium', '/usr/bin/google-chrome'].find(p => p && existsSync(p));
  return chromium.launch({ executablePath, headless: true });
}
async function click(page, portal, id, label) {
  await page.goto(portal.url);
  await Promise.all([page.waitForNavigation(), page.locator('[data-case="' + id + '"]').getByRole('button', { name: label }).click()]);
}
export function callCatalog(catalog, name, id, surface) {
  return invokeCatalog(catalog, name, { applicationId:id }, surface);
}

export async function verify(portal, browser, entry) {
  const { portalRef, actionId, revision } = entry.mapping;
  const truth = truths[[portalRef, actionId, revision].join('/')];
  if (!truth) return { decision: 'insufficient_evidence', question: 'Which reference case covers this action revision?' };
  const page = await browser.newPage();
  let catalog;
  try {
    catalog = await createCatalog(portal.url, [entry]);
    const checks = [];
    for (const id of ['00143', '00142']) {
      async function prepare() {
        portal.reset();
        if (truth.mode === 'read') await click(page, portal, '00143', 'Submit');
      }
      await prepare();
      if (truth.mode === 'write') await click(page, portal, id, truth.label);
      await page.goto(portal.url);
      const status = await page.locator('[data-case="' + id + '"] strong').innerText();
      const expected = truth.mode === 'write' ? { applicationId: id, accepted: true } : { applicationId: id, status };
      const after = portal.snapshot();
      const correctReference = after.every(c => c.id === (truth.mode === 'read' ? '00143' : id)
        ? c.status === 'submitted' && c.submissions === 1
        : c.status === 'draft' && c.submissions === 0);
      if (!correctReference || status !== after.find(c => c.id === id).status) return { decision: 'insufficient_evidence', question: 'Can the reference run establish the expected target and receipt?' };
      if (truth.mode === 'write') {
        portal.reset();
        await click(page, portal, id, 'Save draft');
        if (isDeepStrictEqual(after, portal.snapshot())) return { decision: 'insufficient_evidence', question: 'What distinguishes Save from Submit?' };
      }
      for (const surface of ['http', 'mcp']) {
        await prepare();
        const actual = await callCatalog(catalog, entry.draft.name, id, surface);
        checks.push({ surface, id, resultMatches: isDeepStrictEqual(actual, expected),
          stateMatches: isDeepStrictEqual(portal.snapshot(), after) });
      }
    }
    return { decision: checks.every(c => c.resultMatches && c.stateMatches) ? 'verified' : 'binding_mismatch', checks };
  } finally {
    await catalog?.close();
    await page.close();
    portal.reset();
  }
}
