// Pure logic for CO2 Tables (SPEC.md sections 5.2 to 5.5). No DOM, no Date.now(): the caller passes `now` in ms.
// All inputs and outputs are integer seconds or integer milliseconds.

export const HOLD_FRACTION = 0.4;   // hold = 40% of max hold
export const HOLD_MIN = 15;         // s
export const HOLD_MAX = 60;         // s, planned hold never longer
export const L0_FIRST_REST = 120;   // s, first rest at level 0
export const REST_STEP = 15;        // s, rest shrinks by this each round
export const REST_FLOOR = 15;       // s, no rest is ever shorter
export const ROUNDS = 8;
export const LEVEL_REST_S = 5;      // s taken off the first rest per level
export const MAX_LEVEL = 21;        // (120 - 15) / 5: every rest at the floor
export const RETEST_DAYS = 14;
export const MIN_GAP_H = 20;        // h, a level gain needs this gap from the last non-stopped session
export const WEEK_MAX = 4;          // sessions in any 7 days. More than this never gains a level.
export const TICKS = 5;             // countdown ticks in the last 5 s of each phase
export const STALE_CUE_MS = 1000;   // a cue more than 1 s late is dropped by the caller
export const BASELINE_MIN = 20;     // s
export const BASELINE_MAX = 600;    // s

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const round5 = x => 5 * Math.round(x / 5);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const daysBetween = (from, to) => Math.max(0, Math.floor((to - from) / DAY_MS)); // clock moved back = 0

// ---------- table ----------

export const holdFor = maxHold => Math.min(HOLD_MAX, Math.max(HOLD_MIN, round5(HOLD_FRACTION * maxHold)));

export const planTable = (maxHold, level) => ({
  hold: holdFor(maxHold),
  firstRest: L0_FIRST_REST - LEVEL_REST_S * level,
  restStep: REST_STEP,
  rounds: ROUNDS,
});

export const rests = t =>
  Array.from({ length: t.rounds }, (_, i) => Math.max(REST_FLOOR, t.firstRest - i * t.restStep));

// "2:14" or "134" -> seconds, anything else -> null. The caller checks BASELINE_MIN..BASELINE_MAX.
export function parseDuration(text) {
  const m = /^(?:(\d{1,2}):([0-5]\d)|(\d{1,4}))$/.exec(String(text).trim());
  if (!m) return null;
  return m[3] !== undefined ? Number(m[3]) : Number(m[1]) * 60 + Number(m[2]);
}

// ---------- run clock ----------

// [{ round (1-based), kind: 'breathe'|'hold', start, end }], ms from 0
export function phases(table) {
  const out = [];
  let at = 0;
  rests(table).forEach((rest, i) => {
    out.push({ round: i + 1, kind: 'breathe', start: at, end: (at += rest * 1000) });
    out.push({ round: i + 1, kind: 'hold', start: at, end: (at += table.hold * 1000) });
  });
  return out;
}

export const startRun = (table, now) => ({
  table, phases: phases(table), startedAt: now,
  pausedAt: null, pausedMs: 0, shiftMs: 0,
  early: new Set(),   // rounds whose hold ended early
  skipped: [],        // [fromE, toE] elapsed spans removed by skip, so their ticks never play
  stoppedAt: null,
});

export const elapsed = (run, now) =>
  Math.max(0, (run.pausedAt ?? run.stoppedAt ?? now) - run.startedAt - run.pausedMs + run.shiftMs);

// elapsed == phase.end belongs to the next phase
const phaseAt = (run, e) => run.phases.find(p => e < p.end);

export function snapshot(run, now) {
  const e = elapsed(run, now);
  const p = phaseAt(run, e);
  return {
    done: !p,
    kind: p ? p.kind : null,
    round: p ? p.round : run.table.rounds,
    rounds: run.table.rounds,
    remainingMs: p ? p.end - e : 0,
    completedRounds: run.phases.filter(q => q.kind === 'hold' && q.end <= e && !run.early.has(q.round)).length,
    earlyRounds: [...run.early].sort((a, b) => a - b),
  };
}

// skip, pause, resume and stop return a new run. They return the same run when there is nothing to do.

export function skip(run, now) {
  if (run.stoppedAt !== null) return run;
  const e = elapsed(run, now);
  const p = phaseAt(run, e);
  if (!p) return run;
  return {
    ...run,
    shiftMs: run.shiftMs + p.end - e,
    skipped: [...run.skipped, [e, p.end]],
    early: p.kind === 'hold' ? new Set([...run.early, p.round]) : run.early,
  };
}

// You cannot pause a breath hold: pause in HOLD ends the hold early, then pauses at the next BREATHE.
export function pause(run, now) {
  if (run.stoppedAt !== null || run.pausedAt !== null) return run;
  const p = phaseAt(run, elapsed(run, now));
  return { ...(p && p.kind === 'hold' ? skip(run, now) : run), pausedAt: now };
}

export function resume(run, now) {
  if (run.stoppedAt !== null || run.pausedAt === null) return run;
  return { ...run, pausedMs: run.pausedMs + now - run.pausedAt, pausedAt: null };
}

export const stop = (run, now) => (run.stoppedAt !== null ? run : { ...run, stoppedAt: now });

// Cues with fromE < atE <= toE, in time order. Pass fromE = -1 on the first call to get the cue at 0.
export function cuesBetween(run, fromE, toE) {
  const cues = [];
  run.phases.forEach((p, i) => {
    cues.push({ atE: p.start, type: p.kind });
    if (p.ticks !== false) for (let k = TICKS; k >= 1; k--) cues.push({ atE: p.end - k * 1000, type: 'tick' });
    if (i === run.phases.length - 1) cues.push({ atE: p.end, type: 'done' });
  });
  return cues.filter(c => fromE < c.atE && c.atE <= toE &&
    !(c.type === 'tick' && run.skipped.some(([a, b]) => a <= c.atE && c.atE < b)));
}

// ---------- pre-game warm-up ----------

// 11 minutes, no breath holds. Parts with the same step number are one step on screen.
export const WARMUP = [
  { step: 1, key: 'calm', seconds: 120 },
  { step: 2, key: 'jog', seconds: 180 },
  { step: 3, key: 'shoulders', seconds: 80 },
  { step: 3, key: 'hips', seconds: 80 },
  { step: 3, key: 'ankles', seconds: 80 },
  { step: 4, key: 'jumps', seconds: 120 },
];
export const BREATH_S = 6;          // s in, then s out, in the calm breathing step

// A run that elapsed, pause, resume, stop, skip and cuesBetween accept. Ticks play only before a new step.
export function startWarmup(now) {
  let at = 0;
  const phases = WARMUP.map((w, i) => ({
    round: w.step, kind: 'step', key: w.key, start: at, end: (at += w.seconds * 1000),
    ticks: WARMUP[i + 1]?.step !== w.step,
  }));
  return { ...startRun({ hold: 0, firstRest: 0, restStep: 0, rounds: 0 }, now), table: { rounds: WARMUP.at(-1).step }, phases };
}

// progress: the breath in step 1 (0 = empty, 1 = full), else the elapsed share of the step
export function warmupView(run, now) {
  const e = elapsed(run, now);
  const p = phaseAt(run, e);
  if (!p) return { done: true };
  const step = run.phases.filter(q => q.round === p.round);
  const start = step[0].start, end = step.at(-1).end;
  const calm = p.key === 'calm';
  const wave = ((e - start) / (BREATH_S * 1000)) % 2;   // 0..1 in, 1..2 out
  return {
    done: false, step: p.round, steps: run.table.rounds, key: p.key, remainingMs: end - e,
    breath: calm ? (wave < 1 ? 'in' : 'out') : null,
    progress: calm ? (wave < 1 ? wave : 2 - wave) : (e - start) / (end - start),
  };
}

// "Next step": leave every part of the current step.
export function skipStep(run, now) {
  const from = phaseAt(run, elapsed(run, now));
  let next = run, p = from;
  while (p && p.round === from.round) { next = skip(next, now); p = phaseAt(next, elapsed(next, now)); }
  return next;
}

// ---------- gym sprint drill ----------

// Sprints on a held breath, on land. Protocol from Lapointe et al. 2020 (PMC7739750), weeks 1 and 4.
// shortcut: fixed at 6 sprints a set and nothing is saved, add 8-sprint weeks if he asks for progression.
export const SPRINT = { sets: 3, reps: 6, sprint: 6, rest: 24, setRest: 180 };

// A table run (breathe then hold, per round) with a long rest before each new set.
export function startSprints(now) {
  const { sets, reps, sprint, rest, setRest } = SPRINT;
  const run = startRun({ hold: sprint, firstRest: rest, restStep: 0, rounds: sets * reps }, now);
  let at = 0;
  const phases = run.phases.map(p => {
    const len = p.kind === 'hold' ? sprint : p.round > 1 && p.round % reps === 1 ? setRest : rest;
    return { ...p, start: at, end: (at += len * 1000) };
  });
  return { ...run, phases };
}

// ---------- progression ----------

const RATED = {
  'complete:easy': [2, 'complete-easy'],
  'complete:good': [1, 'complete-good'],
  'complete:hard': [0, 'complete-hard'],
  'early:easy': [0, 'early'],
  'early:good': [0, 'early'],
  'early:hard': [-1, 'early-hard'],
  'stopped:too-hard': [-2, 'stopped-too-hard'],
  'stopped:interrupted': [0, 'stopped-interrupted'],
};
const UNRATED = { complete: 0, early: -1, stopped: -2 }; // worst rating of each outcome

function judge(s) {
  const outcome = s.stopped ? 'stopped' : s.earlyRounds.length > 0 ? 'early' : 'complete';
  const [delta, code] = RATED[`${outcome}:${s.rating}`] ?? [UNRATED[outcome], 'unrated'];
  return { delta, code };
}

export const sessionDelta = s => judge(s).delta;

// Level change for whole days since the last session. -MAX_LEVEL means reset to level 0.
export function layoffPenalty(days) {
  if (days <= 7) return 0;
  if (days <= 14) return -4;
  if (days <= 30) return -8;
  return -MAX_LEVEL;
}

const isSession = e => e.type === 'session';

// Sessions that started in the 7 days that end at t. A start exactly 7 days before t is outside.
const sessionsInWeek = (log, t) => log.filter(e => isSession(e) && e.at <= t && t - e.at < WEEK_MS).length;

export const restDay = (log, now) => sessionsInWeek(log, now) >= WEEK_MAX;

export function plan(log, now) {
  const baseAt = log.findLastIndex(e => e.type === 'baseline');
  if (baseAt < 0) return { needsBaseline: true };
  const baseline = log[baseAt];
  const lastAt = log.findLastIndex(isSession);
  const last = log[lastAt];

  let level = 0;
  const reasons = [];
  const step = (code, delta) => {            // levelDelta is the change after the clamp
    const to = clamp(level + delta, 0, MAX_LEVEL);
    reasons.push({ code, levelDelta: to - level });
    level = to;
  };

  if (!last) {
    step('first', 0);
  } else {
    level = clamp(last.planLevel, 0, MAX_LEVEL);
    const { delta, code } = judge(last);
    const prev = log.slice(0, lastAt).findLast(e => isSession(e) && !e.stopped);
    const tooSoon = delta > 0 && prev !== undefined && last.at - prev.at < MIN_GAP_H * HOUR_MS;
    const weekFull = delta > 0 && sessionsInWeek(log, last.at) > WEEK_MAX;   // the last session was the 5th or later
    const gain = !tooSoon && !weekFull;
    const cut = gain && level + delta > MAX_LEVEL;
    step(code, delta > 0 && !gain ? 0 : delta);
    if (tooSoon) step('too-soon', 0);
    if (weekFull) step('week-full', 0);
    if (cut) step('at-max', 0);

    if (baseAt > lastAt) {                   // a baseline recorded after the last session
      const dH = holdFor(baseline.seconds) - last.planHold;
      if (dH > 0) step('new-max-up', -Math.ceil(4 * dH / 5));
      if (dH < 0) step('new-max-down', 0);
    }

    const penalty = layoffPenalty(daysBetween(last.at, now));
    if (penalty) step(penalty === -MAX_LEVEL ? 'layoff-reset' : 'layoff', penalty);
  }

  const table = planTable(baseline.seconds, level);
  const retestDue = daysBetween(baseline.at, now) >= RETEST_DAYS;
  return {
    needsBaseline: false, baseline, level, table,
    holdDeltaS: last ? table.hold - last.planHold : 0,
    restDeltaS: last ? table.firstRest - last.planFirstRest : 0,
    reasons, retestDue, retestReason: retestDue ? 'age' : null,
  };
}
