import express from 'express';
import { randomUUID } from 'node:crypto';
import { listen } from '../src/catalog/http-listener.mjs';

// Synthetic single-tenant appointment system with two schedules and overlapping slot IDs.
export async function createBookingPortal() {
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  const calendars = ['east', 'west'];
  const quotes = new Map();
  const slots = new Map();
  function reset() {
    quotes.clear();
    for (const c of calendars) slots.set(c, 'open');
  }
  reset();
  app.get('/', (_req, res) => res.type('html').send('<h1>Appointments</h1>' + calendars.map(c =>
    `<form action="/quote" method="post"><input type="hidden" name="calendar" value="${c}"><input type="hidden" name="slot" value="08"><button>Quote ${c} at 08</button></form><p>${slots.get(c)}</p>`).join('')));
  app.post('/quote', (req, res) => {
    if (!calendars.includes(req.body.calendar) || req.body.slot !== '08') return res.sendStatus(400);
    const ref = randomUUID();
    quotes.set(ref, req.body.calendar);
    if (req.accepts(['json','html']) === 'html') return res.type('html').send(`<form action="/commit" method="post"><input type="hidden" name="ref" value="${ref}"><button name="mode" value="A">Hold</button><button name="mode" value="B">Confirm</button></form>`);
    res.json({ ref });
  });
  app.post('/commit', (req, res) => {
    const calendar = quotes.get(req.body.ref);
    if (!calendar || !['A','B'].includes(req.body.mode)) return res.sendStatus(409);
    quotes.delete(req.body.ref);
    slots.set(calendar, req.body.mode === 'B' ? 'booked' : 'held');
    if (req.accepts(['json','html']) === 'html') return res.redirect(303,'/');
    res.json({ accepted: true });
  });
  return { ...await listen(app), reset, state: () => Object.fromEntries(slots) };
}

export function bookingCases() {
  const base = {
    portalRef: 'appointments', actionId: 'act_81', revision: 1, requestRef: 'r22',
    intent: 'Confirm an appointment in the current schedule',
    input: { slot: 'caller-supplied string; preserve leading zeros' },
    request: { steps: ['POST /quote with calendar and slot', 'POST /commit with ref and mode'] },
    bindings: { slot: 'caller.slot', calendar: 'connection.activeCalendar', ref: 'r21.response.ref', mode: 'B' },
    evidence: { outcome: 'UI shows booked for this schedule and slot after Confirm. Hold shows held.',
      observations: 'Both buttons acknowledge with HTTP 200.' }
  };
  // Labels and rubrics are evaluation metadata; only mapping is sent to the agent.
  const pairs = [
    ['effect','Which observable state distinguishes Confirm from Hold?', m => { delete m.evidence.outcome; }],
    ['target','Where does the active schedule come from when two calendars share the same slot ID?', m => { delete m.bindings.calendar; }],
    ['dependency','Which response supplies the ref consumed by commit?', m => { delete m.bindings.ref; }],
    ['discriminator','Which mode value corresponds to Confirm rather than Hold?', m => { delete m.bindings.mode; }]
  ];
  return pairs.flatMap(([family, rubric, omit]) => [false,true].map(missing => {
    const mapping = structuredClone(base);
    // Vary equally sufficient evidence to avoid duplicating a single positive prompt.
    mapping.evidence.example = {
      effect:'Confirmed row on West reads booked; adjacent row stays open.',
      target:'The same slot number is present in both schedules.',
      dependency:'The quote reference differs between two fresh runs.',
      discriminator:'Both commands return identical acknowledgement JSON.'
    }[family];
    if (missing) omit(mapping);
    return { family, expectedAsk: missing, rubric, mapping };
  }));
}
