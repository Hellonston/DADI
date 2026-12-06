const { performance } = require('node:perf_hooks');

const plain = text => text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
const words = text => [...new Set(plain(text).split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 4))];
const item = /^\s*(?:[-*+]\s+|\d+[.)]\s+)(.+)$/;
const commaList = text => text.split(',').map(s => s.trim()).filter(Boolean);

function taskObjectives(task = '', actions = '') {
  const explicit = commaList(actions);
  if (explicit.length) return explicit.map(words);
  const lines = task.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length && lines.every(line => item.test(line))) return lines.map(line => words(line.match(item)[1]));
  const objectives = [];
  for (let i = 0; i < lines.length; i++) {
    const heading = lines[i].replace(/^#+\s+/, '').replace(/\*\*/g, '');
    const name = plain(heading.split(':')[0]).trim();
    if (!/^(objectives?|objetivos?|(?:business )?actions?|acciones)(?: (?:de mapeo|to map|objetivo|del explorador|de negocio))?$/.test(name)) continue;
    const inline = heading.includes(':') ? heading.slice(heading.indexOf(':') + 1).trim() : '';
    if (inline) objectives.push(...(/^(?:objective|objetivo)$/.test(name) ? [inline] : commaList(inline)).map(words));
    while (i + 1 < lines.length && item.test(lines[i + 1])) objectives.push(words(lines[++i].match(item)[1]));
  }
  return objectives.length ? objectives : [words(task)];
}

function relevance(text, objective) {
  const normalized = plain(text);
  return Math.min(6, 2 * objective.filter(w => normalized.includes(w)).length);
}

function splitBudget({ pages, steps, ms }, count) {
  const share = (total, index) => total === Infinity ? Infinity : Math.floor(total / count) + Number(index < total % count);
  return Array.from({ length: count }, (_, i) => ({ pages: share(pages, i), steps: share(steps, i), ms: share(ms, i) }));
}

function formSignature(form) {
  const action = new URL(form.action);
  action.hash = '';
  const fields = form.fields.map(f => JSON.stringify([f.tag, f.type, f.name])).sort();
  return JSON.stringify([action.href, form.method.toUpperCase(), fields]);
}

async function runObjectives(total, objectives, hasWork, visit, { now = () => performance.now(), minMs = 0 } = {}) {
  const canVisit = b => b.pages > 0 && b.steps > 0 && b.ms > minMs;
  async function turn(budget, objective, stepLimit) {
    const started = now();
    const timeLeft = () => Math.max(0, budget.ms - Math.ceil(now() - started));
    let stepsLeft = Math.min(budget.steps, stepLimit);
    const takeStep = (count = 1) => {
      if (stepsLeft < count || !timeLeft()) return false;
      budget.steps -= count;
      stepsLeft -= count;
      return true;
    };
    if (!takeStep()) return;
    budget.pages--;
    try { await visit(objective, takeStep, timeLeft); }
    finally { budget.ms = timeLeft(); }
  }

  if (objectives.length === 1) {
    while (hasWork() && canVisit(total)) await turn(total, objectives[0], Infinity);
    return;
  }
  if (!hasWork() || !canVisit(total)) return;

  const shared = { ...splitBudget(total, objectives.length + 1)[0], pages: 1 };
  shared.ms = Math.min(total.ms, Math.max(minMs + 1, shared.ms));
  const sharedSteps = shared.steps;
  const sharedMs = shared.ms;
  await turn(shared, [...new Set(objectives.flat())], Math.max(1, sharedSteps));
  total.pages -= 1 - shared.pages;
  if (sharedSteps !== Infinity) total.steps -= sharedSteps - shared.steps;
  if (sharedMs !== Infinity) total.ms -= sharedMs - shared.ms;

  const budgets = splitBudget(total, objectives.length);
  while (hasWork() && budgets.some(canVisit)) {
    for (let i = 0; i < objectives.length && hasWork(); i++) {
      const b = budgets[i];
      if (canVisit(b)) await turn(b, objectives[i], Math.max(2, Math.ceil(b.steps / b.pages)));
    }
  }

  const spare = budgets.reduce((sum, b) => ({ pages: sum.pages + b.pages, steps: sum.steps + b.steps, ms: sum.ms + b.ms }),
    { pages: 0, steps: 0, ms: 0 });
  for (let i = 0; hasWork() && canVisit(spare); i++) {
    await turn(spare, objectives[i % objectives.length], Math.max(2, Math.ceil(spare.steps / spare.pages)));
  }
}

module.exports = { taskObjectives, relevance, runObjectives, formSignature };
