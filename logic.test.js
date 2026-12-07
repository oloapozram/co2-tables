import assert from 'node:assert/strict';
import * as L from './logic.js';

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; }
  catch (e) { failed++; console.error(`FAIL ${name}\n  ${e.message.split('\n').join('\n  ')}`); }
}
const eq = assert.deepEqual;

const H = 3_600_000, DAY = 24 * H;
const T0 = 1_700_000_000_000;
const TABLE = L.planTable(120, 0); // hold 50, rests 120..15, 940 s

// ---------- 5.2 constants (coach-reviewed values) ----------
test('constants match SPEC 5.2', () => {
  eq([L.HOLD_FRACTION, L.HOLD_MIN, L.HOLD_MAX, L.L0_FIRST_REST, L.REST_STEP, L.REST_FLOOR, L.ROUNDS],
     [0.4, 15, 60, 120, 15, 15, 8]);
  eq([L.LEVEL_REST_S, L.MAX_LEVEL, L.RETEST_DAYS, L.MIN_GAP_H, L.TICKS, L.STALE_CUE_MS, L.BASELINE_MIN, L.BASELINE_MAX],
     [5, 21, 14, 20, 5, 1000, 20, 600]);
});

// ---------- 7.1 holdFor ----------
test('holdFor: spec cases', () => {
  eq([40, 120, 125, 133, 150, 180, 300].map(L.holdFor), [15, 50, 50, 55, 60, 60, 60]);
});
test('holdFor: floor 15 and cap 60 boundaries', () => {
  eq([20, 37, 43, 44].map(L.holdFor), [15, 15, 15, 20]);   // 8, 14.8, 17.2 -> 15 ; 17.6 -> 20
  eq([143, 144, 149, 150, 600].map(L.holdFor), [55, 60, 60, 60, 60]); // 57.2 -> 55 ; 57.6 -> 60
});

// ---------- 7.2 rests ----------
test('planTable: shape at level 0 and 21', () => {
  eq(L.planTable(120, 0), { hold: 50, firstRest: 120, restStep: 15, rounds: 8 });
  eq(L.planTable(120, 21), { hold: 50, firstRest: 15, restStep: 15, rounds: 8 });
});
test('rests: levels 0, 1, 14, 21 match the 5.3 table', () => {
  eq(L.rests(L.planTable(120, 0)), [120, 105, 90, 75, 60, 45, 30, 15]);
  eq(L.rests(L.planTable(120, 1)), [115, 100, 85, 70, 55, 40, 25, 15]);
  eq(L.rests(L.planTable(120, 14)), [50, 35, 20, 15, 15, 15, 15, 15]);
  eq(L.rests(L.planTable(120, 21)), Array(8).fill(15));
});
test('rests: session lengths match the 5.3 table', () => {
  const len = lvl => L.phases(L.planTable(120, lvl)).at(-1).end / 1000;
  eq([0, 1, 14, 21].map(len), [940, 905, 580, 520]);
});
test('rests: never below the 15 s floor, integers, every level', () => {
  for (let lvl = 0; lvl <= L.MAX_LEVEL; lvl++) {
    const r = L.rests(L.planTable(120, lvl));
    assert.equal(r.length, 8);
    assert.ok(r.every(x => Number.isInteger(x) && x >= 15), `level ${lvl}: ${r}`);
    assert.equal(r[0], 120 - 5 * lvl);
  }
});
test('rests: rounds past 8 stay at the floor, restStep 0 is constant', () => {
  eq(L.rests({ hold: 50, firstRest: 120, restStep: 15, rounds: 10 }), [120, 105, 90, 75, 60, 45, 30, 15, 15, 15]);
  eq(L.rests({ hold: 30, firstRest: 40, restStep: 0, rounds: 4 }), [40, 40, 40, 40]);
});

// ---------- 7.3 phases and boundaries ----------
test('phases: B 120 level 0 totals 940 000 ms, alternates breathe/hold, rounds 1-based', () => {
  const p = L.phases(TABLE);
  assert.equal(p.length, 16);
  assert.equal(p.at(-1).end, 940_000);
  eq(p[0], { round: 1, kind: 'breathe', start: 0, end: 120_000 });
  eq(p[1], { round: 1, kind: 'hold', start: 120_000, end: 170_000 });
  eq(p[15], { round: 8, kind: 'hold', start: 890_000, end: 940_000 });
  p.forEach((q, i) => { if (i) assert.equal(q.start, p[i - 1].end); });
});
test('snapshot: exact phase boundaries (elapsed == end belongs to the next phase)', () => {
  const r = L.startRun(TABLE, T0);
  const at = ms => L.snapshot(r, T0 + ms);
  eq(at(0), { done: false, kind: 'breathe', round: 1, rounds: 8, remainingMs: 120_000, completedRounds: 0, earlyRounds: [] });
  eq(at(119_999), { done: false, kind: 'breathe', round: 1, rounds: 8, remainingMs: 1, completedRounds: 0, earlyRounds: [] });
  eq(at(120_000), { done: false, kind: 'hold', round: 1, rounds: 8, remainingMs: 50_000, completedRounds: 0, earlyRounds: [] });
  eq(at(169_999).completedRounds, 0);
  eq(at(170_000), { done: false, kind: 'breathe', round: 2, rounds: 8, remainingMs: 105_000, completedRounds: 1, earlyRounds: [] });
  eq(at(939_999), { done: false, kind: 'hold', round: 8, rounds: 8, remainingMs: 1, completedRounds: 7, earlyRounds: [] });
});
test('snapshot: last phase end returns done', () => {
  const r = L.startRun(TABLE, T0);
  const done = { done: true, kind: null, round: 8, rounds: 8, remainingMs: 0, completedRounds: 8, earlyRounds: [] };
  eq(L.snapshot(r, T0 + 940_000), done);
  eq(L.snapshot(r, T0 + 9_999_999), done);
});
test('snapshot: long background gap skips several phases by wall clock', () => {
  const r = L.startRun(TABLE, T0);
  eq(L.snapshot(r, T0 + 5_000).round, 1);
  // 400 s later: r1 B+H (170), r2 B+H (325), now 75 s into the round 3 rest of 90 s
  eq(L.snapshot(r, T0 + 400_000), { done: false, kind: 'breathe', round: 3, rounds: 8, remainingMs: 15_000, completedRounds: 2, earlyRounds: [] });
});
test('elapsed: a clock moved back before the start reads 0, not negative', () => {
  const r = L.startRun(TABLE, T0);
  assert.equal(L.elapsed(r, T0 - 5_000), 0);
  assert.equal(L.snapshot(r, T0 - 5_000).remainingMs, 120_000);
});

// ---------- 7.4 run clock ----------
test('pause in BREATHE freezes remainingMs, resume continues', () => {
  let r = L.pause(L.startRun(TABLE, T0), T0 + 30_000);
  assert.equal(L.snapshot(r, T0 + 30_000).remainingMs, 90_000);
  assert.equal(L.snapshot(r, T0 + 500_000).remainingMs, 90_000);
  eq(L.snapshot(r, T0 + 500_000).earlyRounds, []);
  r = L.resume(r, T0 + 500_000);
  assert.equal(L.snapshot(r, T0 + 500_000).remainingMs, 90_000);
  assert.equal(L.elapsed(r, T0 + 500_001), 30_001);
  assert.equal(L.snapshot(r, T0 + 590_000).kind, 'hold');
});
test('pause in HOLD ends the hold early and resumes into BREATHE', () => {
  let r = L.pause(L.startRun(TABLE, T0), T0 + 130_000);
  const frozen = { done: false, kind: 'breathe', round: 2, rounds: 8, remainingMs: 105_000, completedRounds: 0, earlyRounds: [1] };
  eq(L.snapshot(r, T0 + 130_000), frozen);
  eq(L.snapshot(r, T0 + 300_000), frozen);
  r = L.resume(r, T0 + 300_000);
  eq(L.snapshot(r, T0 + 300_000), frozen);
  eq(L.snapshot(r, T0 + 405_000).kind, 'hold');
  eq(L.snapshot(r, T0 + 405_000).round, 2);
});
test('skip BREATHE starts HOLD early with no penalty', () => {
  const r = L.skip(L.startRun(TABLE, T0), T0 + 10_000);
  eq(L.snapshot(r, T0 + 10_000), { done: false, kind: 'hold', round: 1, rounds: 8, remainingMs: 50_000, completedRounds: 0, earlyRounds: [] });
  eq(L.snapshot(r, T0 + 60_000).completedRounds, 1);
});
test('skip HOLD adds the round to early and does not count it complete', () => {
  const r = L.skip(L.startRun(TABLE, T0), T0 + 130_000);
  eq(L.snapshot(r, T0 + 130_000), { done: false, kind: 'breathe', round: 2, rounds: 8, remainingMs: 105_000, completedRounds: 0, earlyRounds: [1] });
});
test('skip the last HOLD finishes the session with round 8 early', () => {
  const r = L.skip(L.startRun(TABLE, T0), T0 + 900_000);
  eq(L.snapshot(r, T0 + 900_000), { done: true, kind: null, round: 8, rounds: 8, remainingMs: 0, completedRounds: 7, earlyRounds: [8] });
  assert.equal(L.skip(r, T0 + 900_001), r); // nothing left to skip
});
test('stop at round 5 gives completedRounds 4 and freezes the clock', () => {
  const r = L.stop(L.startRun(TABLE, T0), T0 + 660_000);
  const s = L.snapshot(r, T0 + 660_000);
  eq([s.round, s.kind, s.completedRounds, s.done], [5, 'hold', 4, false]);
  eq(L.snapshot(r, T0 + 5_000_000), s);
  assert.equal(L.skip(r, T0 + 661_000), r);
  assert.equal(L.pause(r, T0 + 661_000), r);
  assert.equal(L.stop(r, T0 + 700_000), r);
});
test('stop during the round 5 rest also gives completedRounds 4', () => {
  const s = L.snapshot(L.stop(L.startRun(TABLE, T0), T0 + 600_000), T0 + 600_000);
  eq([s.round, s.kind, s.completedRounds], [5, 'breathe', 4]);
});
test('run functions return a new run and leave the input unchanged', () => {
  const r = L.startRun(TABLE, T0);
  const r2 = L.skip(r, T0 + 130_000);
  assert.notEqual(r2, r);
  eq([r.shiftMs, r.early.size, r.pausedAt, r.stoppedAt], [0, 0, null, null]);
  assert.equal(L.resume(r, T0 + 1), r);                    // not paused
  const p = L.pause(r, T0 + 1_000);
  assert.equal(L.pause(p, T0 + 2_000), p);                 // already paused
});

// ---------- 7.5 cues ----------
test('cues: each phase has exactly 1 start cue and 5 ticks', () => {
  const r = L.startRun(TABLE, T0);
  const all = L.cuesBetween(r, -1, 940_000);
  assert.equal(all.length, 16 + 80 + 1);
  for (const p of r.phases) {
    const mine = all.filter(c => c.atE >= p.start && c.atE < p.end);
    eq(mine, [{ atE: p.start, type: p.kind },
              ...[5, 4, 3, 2, 1].map(k => ({ atE: p.end - k * 1000, type: 'tick' }))]);
  }
});
test('cues: the last HOLD ends with done, not breathe', () => {
  const r = L.startRun(TABLE, T0);
  eq(L.cuesBetween(r, 939_000, 950_000), [{ atE: 940_000, type: 'done' }]);
});
test('cues: window is (from, to], adjacent windows never repeat or lose a cue', () => {
  const r = L.startRun(TABLE, T0);
  eq(L.cuesBetween(r, 119_999, 120_000), [{ atE: 120_000, type: 'hold' }]);
  eq(L.cuesBetween(r, 120_000, 120_150), []);
  const swept = [];
  for (let from = -1; from < 940_000; from += 137) swept.push(...L.cuesBetween(r, from, from + 137));
  eq(swept, L.cuesBetween(r, -1, 940_000));
});
test('cues: no ticks from a skipped remainder, the next start cue still plays', () => {
  const r0 = L.startRun(TABLE, T0);
  eq(L.cuesBetween(L.skip(r0, T0 + 130_000), 130_000, 170_150), [{ atE: 170_000, type: 'breathe' }]);
  eq(L.cuesBetween(L.skip(r0, T0 + 10_000), 10_000, 120_000), [{ atE: 120_000, type: 'hold' }]);
  eq(L.cuesBetween(L.skip(r0, T0 + 167_500), 167_500, 170_000), [{ atE: 170_000, type: 'breathe' }]);
  eq(L.cuesBetween(L.pause(r0, T0 + 130_000), 130_000, 170_000), [{ atE: 170_000, type: 'breathe' }]);
  eq(L.cuesBetween(L.skip(r0, T0 + 900_000), 900_000, 940_000), [{ atE: 940_000, type: 'done' }]);
});

// ---------- 7.6 sessionDelta ----------
const sess = (at, planLevel, o = {}) => ({
  type: 'session', at, planLevel, planHold: 50, planFirstRest: 120 - 5 * planLevel,
  table: { hold: 50, firstRest: 120 - 5 * planLevel, restStep: 15, rounds: 8 },
  completedRounds: 8, earlyRounds: [], stopped: false, rating: 'good', ...o,
});
const EARLY = { earlyRounds: [3], completedRounds: 7 };
const STOPPED = { stopped: true, completedRounds: 4 };
const d = o => L.sessionDelta(sess(T0, 5, o));

test('sessionDelta: complete rows', () => {
  eq(['easy', 'good', 'hard', null].map(rating => d({ rating })), [2, 1, 0, 0]);
});
test('sessionDelta: early rows', () => {
  eq(['easy', 'good', 'hard', null].map(rating => d({ ...EARLY, rating })), [0, 0, -1, -1]);
});
test('sessionDelta: stopped rows', () => {
  eq(['too-hard', 'interrupted', null].map(rating => d({ ...STOPPED, rating })), [-2, 0, -2]);
});
test('sessionDelta: stopped wins over early', () => {
  eq(d({ ...STOPPED, earlyRounds: [2], rating: 'interrupted' }), 0);
  eq(d({ ...STOPPED, earlyRounds: [2], rating: null }), -2);
});
test('sessionDelta: a rating that does not belong to the outcome counts as unrated (worst)', () => {
  eq(d({ rating: 'too-hard' }), 0);
  eq(d({ ...EARLY, rating: 'interrupted' }), -1);
  eq(d({ ...STOPPED, rating: 'easy' }), -2);
  eq(d({ rating: undefined }), 0);
});

// ---------- layoffPenalty ----------
test('layoffPenalty: bracket edges 7/8/14/15/30/31, negative days', () => {
  eq([-3, 0, 7, 8, 14, 15, 30, 31, 400].map(L.layoffPenalty), [0, 0, 0, -4, -4, -8, -8, -21, -21]);
});

// ---------- 7.7 plan ----------
const base = (at, seconds = 120) => ({ type: 'baseline', at, seconds, source: 'entered' });
const codes = p => p.reasons.map(r => r.code);

test('plan: empty log needs a baseline', () => {
  eq(L.plan([], T0), { needsBaseline: true });
  eq(L.plan([sess(T0, 3)], T0 + DAY), { needsBaseline: true });
});
test('plan: baseline only gives level 0 with reason first', () => {
  const b = base(T0);
  eq(L.plan([b], T0 + H), {
    needsBaseline: false, baseline: b, level: 0,
    table: { hold: 50, firstRest: 120, restStep: 15, rounds: 8 },
    holdDeltaS: 0, restDeltaS: 0, reasons: [{ code: 'first', levelDelta: 0 }],
    retestDue: false, retestReason: null,
  });
});
test('plan: good from 0 -> 1, rests 5 s shorter', () => {
  const p = L.plan([base(T0), sess(T0, 0)], T0 + DAY);
  eq([p.level, p.restDeltaS, p.holdDeltaS], [1, -5, 0]);
  eq(p.reasons, [{ code: 'complete-good', levelDelta: 1 }]);
  eq(p.table, { hold: 50, firstRest: 115, restStep: 15, rounds: 8 });
});
test('plan: easy +2, hard 0, early-hard -1, each with its code', () => {
  const run = o => L.plan([base(T0), sess(T0, 5, o)], T0 + DAY);
  eq([run({ rating: 'easy' }).level, codes(run({ rating: 'easy' }))], [7, ['complete-easy']]);
  eq([run({ rating: 'hard' }).level, codes(run({ rating: 'hard' }))], [5, ['complete-hard']]);
  eq([run({ ...EARLY, rating: 'good' }).level, codes(run({ ...EARLY, rating: 'good' }))], [5, ['early']]);
  eq([run({ ...EARLY, rating: 'hard' }).level, codes(run({ ...EARLY, rating: 'hard' }))], [4, ['early-hard']]);
  eq([run({ ...STOPPED, rating: 'interrupted' }).level, codes(run({ ...STOPPED, rating: 'interrupted' }))], [5, ['stopped-interrupted']]);
});
test('plan: easy from 20 -> 21 with at-max', () => {
  const p = L.plan([base(T0), sess(T0, 20, { rating: 'easy' })], T0 + DAY);
  eq(p.level, 21);
  eq(p.reasons, [{ code: 'complete-easy', levelDelta: 1 }, { code: 'at-max', levelDelta: 0 }]);
  eq(L.rests(p.table), Array(8).fill(15));
});
test('plan: level 21 stays 21 with at-max, easy from 19 has no at-max', () => {
  const p = L.plan([base(T0), sess(T0, 21)], T0 + DAY);
  eq([p.level, codes(p)], [21, ['complete-good', 'at-max']]);
  const q = L.plan([base(T0), sess(T0, 19, { rating: 'easy' })], T0 + DAY);
  eq([q.level, codes(q)], [21, ['complete-easy']]);
});
test('plan: too-hard from 1 -> 0 (clamped), level 0 stays 0', () => {
  const p = L.plan([base(T0), sess(T0, 1, { ...STOPPED, rating: 'too-hard' })], T0 + DAY);
  eq(p.level, 0);
  eq(p.reasons, [{ code: 'stopped-too-hard', levelDelta: -1 }]);
  eq(L.plan([base(T0), sess(T0, 0, { ...STOPPED, rating: 'too-hard' })], T0 + DAY).level, 0);
});
test('plan: unrated session takes the worst rating and says unrated', () => {
  const run = o => L.plan([base(T0), sess(T0, 5, { rating: null, ...o })], T0 + DAY);
  eq(run({}).reasons, [{ code: 'unrated', levelDelta: 0 }]);
  eq(run(EARLY).reasons, [{ code: 'unrated', levelDelta: -1 }]);
  eq(run(STOPPED).reasons, [{ code: 'unrated', levelDelta: -2 }]);
  eq(run(STOPPED).level, 3);
});
test('plan: layoff edges 7/8/14/15/30/31 days -> 0, -4, -4, -8, -8, reset', () => {
  const at = days => L.plan([base(T0), sess(T0, 10, { rating: 'hard' })], T0 + days * DAY);
  eq([7, 8, 14, 15, 30, 31].map(n => at(n).level), [10, 6, 6, 2, 2, 0]);
  eq(codes(at(7)), ['complete-hard']);
  eq(at(8).reasons, [{ code: 'complete-hard', levelDelta: 0 }, { code: 'layoff', levelDelta: -4 }]);
  eq(at(15).reasons[1], { code: 'layoff', levelDelta: -8 });
  eq(at(31).reasons[1], { code: 'layoff-reset', levelDelta: -10 });
  eq(L.plan([base(T0), sess(T0, 10, { rating: 'hard' })], T0 + 8 * DAY - 1).level, 10); // 7.99 days floors to 7
  eq(L.plan([base(T0), sess(T0, 21)], T0 + 31 * DAY).level, 0);
});
test('plan: device clock moved back (negative gap) counts as 0 days', () => {
  const p = L.plan([base(T0), sess(T0, 10, { rating: 'hard' })], T0 - 40 * DAY);
  eq([p.level, p.retestDue], [10, false]);
});
test('plan: new max with dH 10 -> -8 levels, dH 5 -> -4', () => {
  const s = sess(T0, 10, { rating: 'hard' });
  const p = L.plan([base(T0), s, base(T0 + H, 150)], T0 + DAY);
  eq([p.level, p.holdDeltaS, p.table.hold, p.restDeltaS], [2, 10, 60, 40]);
  eq(p.reasons, [{ code: 'complete-hard', levelDelta: 0 }, { code: 'new-max-up', levelDelta: -8 }]);
  const q = L.plan([base(T0), s, base(T0 + H, 133)], T0 + DAY);
  eq([q.level, q.holdDeltaS], [6, 5]);
});
test('plan: new max lower or same hold leaves the level unchanged', () => {
  const s = sess(T0, 10, { rating: 'hard' });
  const p = L.plan([base(T0), s, base(T0 + H, 100)], T0 + DAY);
  eq([p.level, p.holdDeltaS, p.table.hold], [10, -10, 40]);
  eq(p.reasons[1], { code: 'new-max-down', levelDelta: 0 });
  const q = L.plan([base(T0), s, base(T0 + H, 125)], T0 + DAY); // 125 -> 50, same hold
  eq([q.level, codes(q)], [10, ['complete-hard']]);
});
test('plan: a baseline older than the last session applies no new-max rule', () => {
  const p = L.plan([base(T0, 100), base(T0 + H, 150), sess(T0 + 2 * H, 10, { rating: 'hard', planHold: 60 })], T0 + DAY);
  eq([p.level, p.holdDeltaS, codes(p)], [10, 0, ['complete-hard']]);
});
test('plan: retestDue at day 14, not at day 13, including at max level', () => {
  const log = at => [base(T0), sess(at, 21)];
  const p13 = L.plan(log(T0 + 13 * DAY), T0 + 14 * DAY - 1);
  const p14 = L.plan(log(T0 + 13 * DAY), T0 + 14 * DAY);
  eq([p13.level, p13.retestDue, p13.retestReason], [21, false, null]);
  eq([p14.level, p14.retestDue, p14.retestReason], [21, true, 'age']);
  eq(L.plan([base(T0)], T0 + 14 * DAY).retestDue, true);
  eq(L.plan([base(T0)], T0 + 13 * DAY).retestDue, false);
  eq(L.plan([base(T0), base(T0 + 10 * DAY)], T0 + 14 * DAY).retestDue, false); // newest baseline counts
});
test('plan: good 2 h after a complete session -> unchanged, too-soon', () => {
  const p = L.plan([base(T0), sess(T0, 0), sess(T0 + 2 * H, 1)], T0 + DAY);
  eq(p.level, 1);
  eq(p.reasons, [{ code: 'complete-good', levelDelta: 0 }, { code: 'too-soon', levelDelta: 0 }]);
});
test('plan: MIN_GAP_H boundary, 19.9 h is too soon, 20 h is a gain', () => {
  const after = gap => L.plan([base(T0), sess(T0, 0), sess(T0 + gap, 1, { rating: 'easy' })], T0 + 2 * DAY);
  eq([after(19.9 * H).level, codes(after(19.9 * H))], [1, ['complete-easy', 'too-soon']]);
  eq([after(20 * H - 1).level], [1]);
  eq([after(20 * H).level, codes(after(20 * H))], [3, ['complete-easy']]);
});
test('plan: good 2 h after a stopped session -> +1', () => {
  const log = [base(T0), sess(T0, 0), sess(T0 + 5 * DAY, 1, { ...STOPPED, rating: 'interrupted' }), sess(T0 + 5 * DAY + 2 * H, 1)];
  const p = L.plan(log, T0 + 6 * DAY);
  eq([p.level, codes(p)], [2, ['complete-good']]);
  const only = L.plan([base(T0), sess(T0, 1, { ...STOPPED, rating: 'interrupted' }), sess(T0 + 2 * H, 1)], T0 + DAY);
  eq(only.level, 2); // no earlier non-stopped session at all
});
test('plan: too-soon never blocks a step back', () => {
  const p = L.plan([base(T0), sess(T0, 5), sess(T0 + 2 * H, 6, { ...EARLY, rating: 'hard' })], T0 + DAY);
  eq([p.level, codes(p)], [5, ['early-hard']]);
});
test('plan: every level in a long easy streak stays an integer in 0..21', () => {
  const log = [base(T0)];
  for (let k = 0; k < 15; k++) {
    const p = L.plan(log, T0 + 2 * k * DAY);   // every second day: inside the weekly limit
    assert.ok(Number.isInteger(p.level) && p.level >= 0 && p.level <= 21);
    log.push(sess(T0 + 2 * k * DAY, p.level, { rating: 'easy' }));
  }
  eq(L.plan(log, T0 + 30 * DAY).level, 21);
});

// ---------- 7.8 replay consistency ----------
test('replay: a scripted 10-session log reproduces every stored planLevel', () => {
  const script = [ // [start, overrides], levels worked out by hand below
    [0, {}],                                              // plan 0 (first)        good  +1
    [DAY, { rating: 'easy' }],                            // plan 1                easy  +2
    [2 * DAY, { rating: 'hard' }],                        // plan 3                hard   0
    [3 * DAY, { ...EARLY, rating: 'hard' }],              // plan 3                early-hard -1
    [4 * DAY, { rating: 'easy' }],                        // plan 2                easy, 5th in 7 days: week-full 0
    [4 * DAY + 2 * H, {}],                                // plan 2                good, too-soon and week-full 0
    [5 * DAY, { ...STOPPED, rating: 'too-hard' }],        // plan 2                too-hard -2
    [6 * DAY, { ...STOPPED, rating: 'interrupted' }],     // plan 0                interrupted 0
    [7 * DAY, { rating: null }],                          // plan 0                unrated 0
    [17 * DAY, { rating: 'easy' }],                       // plan 0 (10 d layoff -4, clamped)
  ];
  const log = [base(T0)];
  for (const [off, o] of script) {
    const p = L.plan(log, T0 + off);
    log.push(sess(T0 + off, p.level, { planHold: p.table.hold, planFirstRest: p.table.firstRest, ...o }));
  }
  const sessions = log.filter(e => e.type === 'session');
  eq(sessions.map(s => s.planLevel), [0, 1, 3, 3, 2, 2, 2, 0, 0, 0]);
  eq(L.plan(log, T0 + 18 * DAY).level, 2);
  sessions.forEach(s => {
    const before = log.slice(0, log.indexOf(s));
    eq(L.plan(before, s.at).level, s.planLevel);
  });
});

// ---------- weekly limit (RESEARCH-pregame.md B7, B8) ----------
const daily = n => [base(T0), ...Array.from({ length: n }, (_, k) => sess(T0 + k * DAY, k))];   // n good sessions, one a day

test('WEEK_MAX is 4', () => { eq(L.WEEK_MAX, 4); });
test('plan: 3 and 4 sessions in 7 days still gain', () => {
  eq([L.plan(daily(3), T0 + 3 * DAY).level, codes(L.plan(daily(3), T0 + 3 * DAY))], [3, ['complete-good']]);
  eq([L.plan(daily(4), T0 + 4 * DAY).level, codes(L.plan(daily(4), T0 + 4 * DAY))], [4, ['complete-good']]);
});
test('plan: the 5th session in 7 days gains nothing, week-full', () => {
  const p = L.plan(daily(5), T0 + 5 * DAY);
  eq(p.level, 4);
  eq(p.reasons, [{ code: 'complete-good', levelDelta: 0 }, { code: 'week-full', levelDelta: 0 }]);
  eq(L.plan(daily(6), T0 + 6 * DAY).level, 5);   // the 6th is also over the limit: stays at its own level
  eq(codes(L.plan(daily(6), T0 + 6 * DAY)), ['complete-good', 'week-full']);
});
test('plan: a session exactly 7 days before the last one is outside the window', () => {
  const log = first => [base(T0), sess(first, 0), sess(T0 + 4 * DAY, 1), sess(T0 + 5 * DAY, 2), sess(T0 + 6 * DAY, 3), sess(T0 + 7 * DAY, 4)];
  eq([L.plan(log(T0), T0 + 8 * DAY).level, codes(L.plan(log(T0), T0 + 8 * DAY))], [5, ['complete-good']]);
  eq([L.plan(log(T0 + 1), T0 + 8 * DAY).level, codes(L.plan(log(T0 + 1), T0 + 8 * DAY))], [4, ['complete-good', 'week-full']]);
});
test('plan: week-full never blocks a step back', () => {
  const log = [...daily(4), sess(T0 + 4 * DAY, 4, { ...EARLY, rating: 'hard' })];
  const p = L.plan(log, T0 + 5 * DAY);
  eq([p.level, codes(p)], [3, ['early-hard']]);
});
test('plan: week-full and too-soon together, level change still 0', () => {
  const log = [...daily(4), sess(T0 + 3 * DAY + 2 * H, 4, { rating: 'easy' })];
  const p = L.plan(log, T0 + 4 * DAY);
  eq(p.level, 4);
  eq(p.reasons, [{ code: 'complete-easy', levelDelta: 0 }, { code: 'too-soon', levelDelta: 0 }, { code: 'week-full', levelDelta: 0 }]);
});
test('plan: stopped sessions count toward the week', () => {
  const log = [base(T0), sess(T0, 0, { ...STOPPED, rating: 'interrupted' }), sess(T0 + DAY, 0), sess(T0 + 2 * DAY, 1), sess(T0 + 3 * DAY, 2), sess(T0 + 4 * DAY, 3)];
  eq(codes(L.plan(log, T0 + 5 * DAY)), ['complete-good', 'week-full']);
});
test('restDay: true from 4 sessions in the last 7 days', () => {
  const at = T0 + 3 * DAY + H;
  eq([0, 3, 4, 5].map(n => L.restDay(daily(n), at)), [false, false, true, true]);
  eq(L.restDay(daily(4), T0 + 7 * DAY - 1), true);    // the first session is 1 ms inside the window
  eq(L.restDay(daily(4), T0 + 7 * DAY), false);        // exactly 7 days old: outside
  eq(L.restDay([base(T0)], T0), false);                // a max hold is not a session
});

// ---------- pre-game warm-up (RESEARCH-pregame.md A4) ----------
const W = L.startWarmup(T0);
const wv = s => L.warmupView(W, T0 + s * 1000);

test('warm-up: 4 steps, 11 minutes, no breath hold', () => {
  const perStep = [1, 2, 3, 4].map(n => L.WARMUP.filter(w => w.step === n).reduce((a, w) => a + w.seconds, 0));
  eq(perStep, [120, 180, 240, 120]);
  eq(W.phases.at(-1).end, 660_000);
  eq(L.WARMUP.map(w => w.key), ['calm', 'jog', 'shoulders', 'hips', 'ankles', 'jumps']);
  eq(W.phases.some(p => p.kind === 'hold'), false);
});
test('warm-up view: step, part and time left in the step', () => {
  const at = s => { const v = wv(s); return [v.step, v.key, v.remainingMs]; };
  eq(at(0), [1, 'calm', 120_000]);
  eq(at(120), [2, 'jog', 180_000]);
  eq(at(300), [3, 'shoulders', 240_000]);
  eq(at(380), [3, 'hips', 160_000]);
  eq(at(460), [3, 'ankles', 80_000]);
  eq(at(540), [4, 'jumps', 120_000]);
  eq([wv(0).steps, wv(659.999).done, wv(660).done], [4, false, true]);
});
test('warm-up view: breath pacer in step 1 only, 6 s in and 6 s out', () => {
  eq([0, 3, 5.999, 6, 9, 12, 15].map(s => wv(s).breath), ['in', 'in', 'in', 'out', 'out', 'in', 'in']);
  eq([0, 3, 6, 9, 12].map(s => wv(s).progress), [0, 0.5, 1, 0.5, 0]);
  eq(wv(130).breath, null);
  eq([wv(120).progress, wv(210).progress, wv(420).progress], [0, 0.5, 0.5]);   // other steps: share of the step
});
test('warm-up cues: one start cue per part, ticks only at the end of a step, done at the end', () => {
  const cues = L.cuesBetween(W, -1, 660_000);
  eq(cues.filter(c => c.type === 'step').map(c => c.atE / 1000), [0, 120, 300, 380, 460, 540]);
  eq(cues.filter(c => c.type === 'tick').length, 20);
  eq(L.cuesBetween(W, 370_000, 379_999), []);                      // no ticks before a sub-part cue
  eq(L.cuesBetween(W, 534_999, 539_999).map(c => c.type), Array(5).fill('tick'));
  eq(cues.at(-1), { atE: 660_000, type: 'done' });
});
test('warm-up: next step leaves the whole step, pause freezes the clock', () => {
  const next = L.skipStep(W, T0 + 310_000);                       // in "shoulders"
  eq([L.warmupView(next, T0 + 310_000).step, L.warmupView(next, T0 + 310_000).remainingMs], [4, 120_000]);
  eq(L.cuesBetween(next, 540_000 - 1, 540_000).map(c => c.type), ['step']);
  eq(L.cuesBetween(next, 310_000, 539_999).filter(c => c.type === 'tick'), []);   // no tick from the skipped part
  eq(L.warmupView(L.skipStep(next, T0 + 320_000), T0 + 320_000).done, true);
  const paused = L.pause(W, T0 + 30_000);
  eq(L.warmupView(paused, T0 + 500_000).remainingMs, 90_000);
  eq(L.warmupView(L.resume(paused, T0 + 500_000), T0 + 501_000).remainingMs, 89_000);
});
test('sprint drill: 3 sets of 6 sprints of 6 s, 24 s between sprints, 3 min between sets', () => {
  const R = L.startSprints(T0);
  const len = p => (p.end - p.start) / 1000;
  eq(R.phases.length, 36);
  eq(R.phases.filter(p => p.kind === 'hold').every(p => len(p) === 6), true);
  eq(R.phases.filter(p => p.kind === 'breathe').map(len),
    [24, 24, 24, 24, 24, 24, 180, 24, 24, 24, 24, 24, 180, 24, 24, 24, 24, 24]);
  eq(R.phases.every((p, i) => p.start === (i ? R.phases[i - 1].end : 0)), true);
  eq(R.phases.at(-1).end, 852_000);
  const s = L.snapshot(R, T0 + 24_000);
  eq([s.kind, s.round, s.rounds, s.remainingMs], ['hold', 1, 18, 6000]);
  eq(L.snapshot(R, T0 + 852_000).done, true);
});
test('table cues are unchanged: 6 cues per phase plus done', () => {
  eq(L.cuesBetween(L.startRun(TABLE, T0), -1, 940_000).length, 16 * 6 + 1);
});

// ---------- 7.9 parseDuration ----------
test('parseDuration: spec cases', () => {
  eq(['2:14', '134', '2:75', '', 'abc'].map(L.parseDuration), [134, 134, null, null, null]);
});
test('parseDuration: edges', () => {
  eq([' 2:14 ', '0:45', '10:00', '214'].map(L.parseDuration), [134, 45, 600, 214]);
  eq(['2:5', '2:', ':30', '-5', '1.5', '2:14:00', '1e2', '2 14'].map(L.parseDuration), Array(8).fill(null));
});

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
