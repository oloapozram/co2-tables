// CO2 Tables: DOM, audio, vibration, wake lock, storage, back button. All time math lives in logic.js.
import {
  plan, rests, parseDuration, startRun, elapsed, snapshot, skip, pause, resume, stop, cuesBetween,
  restDay, startWarmup, warmupView, skipStep, startSprints, SPRINT,
  BASELINE_MIN, BASELINE_MAX, STALE_CUE_MS,
} from './logic.js';

const KEY = 'co2.log';
const READY_MS = 3000;      // 3-2-1 lead-in
const HOLD_MS = 700;        // press-and-hold time
const LOOKAHEAD_MS = 200;   // cues are put on the audio clock this far ahead
const TAP_GUARD_MS = 600;   // a new screen ignores taps this long, so the second tap of a double tap cannot answer it
const TEST_TABLE = { hold: 3600, firstRest: 120, restStep: 0, rounds: 1 }; // max hold test: 2:00 breathe, then count up
const ALERTS = ['back-on-run', 'run-alert-paused', 'run-alert-sound-off', 'run-alert-no-sound', 'run-alert-screen']; // priority order
// [frequency Hz, offset s, length s]
const SOUNDS = {
  breathe: [[660, 0, 0.15], [880, 0.25, 0.15]],
  hold: [[330, 0, 0.7]],
  tick: [[1000, 0, 0.05]],
  done: [[660, 0, 0.15], [880, 0.25, 0.15], [1100, 0.5, 0.25]],
};
const BUZZ = { hold: [400], breathe: [100, 80, 100], done: [100, 80, 100, 80, 100] };
SOUNDS.step = SOUNDS.breathe;   // a new warm-up step sounds like BREATHE
BUZZ.step = BUZZ.breathe;

const $ = id => document.getElementById(id);
const fmt = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
const copyEl = sel => $('copy').content.querySelector(sel);
const copy = (key, vars = {}) =>
  copyEl(`[data-key="${key}"]`).textContent.replace(/\{(\w+)\}/g, (_, k) => vars[k]);
const setText = (el, text) => { if (el.textContent !== text) el.textContent = text; };
const tooSoon = since => Date.now() - since < TAP_GUARD_MS;

const S = {
  log: [], plan: null, view: 'home',
  mode: null,          // 'session' | 'test' | 'warmup' while #run or #done is open
  planned: null,       // the plan a session started from
  ready: null,         // ms time when the lead-in ends
  run: null, lastE: 0, // lastE: cues up to this elapsed ms are already scheduled
  entry: null, saved: false,   // saved: the unrated session is already the last log entry
  seconds: null, doneAt: 0, homeAt: 0,
  timer: 0, raf: 0, press: null, swallow: false, downKind: null,
  pushed: false, ignorePop: false,
  ctx: null, nodes: new Set(), buzzTimers: [], lock: null,
  alerts: new Set(), backTimer: 0, toastTimer: 0,
};

// ---------- storage ----------

function load() {
  try {
    const log = JSON.parse(localStorage.getItem(KEY));
    return Array.isArray(log) ? log : [];
  } catch { return []; }
}

// Throws when the phone refuses the write. The caller shows the error line.
function store(next) {
  localStorage.setItem(KEY, JSON.stringify(next));
  S.log = next;
  navigator.storage?.persist?.().catch(() => {});
}
const append = entry => store([...S.log, entry]);

const hasBaseline = () => S.log.some(e => e.type === 'baseline');

// ---------- views and the back button ----------

function show(id) {
  for (const v of ['home', 'setup', 'run', 'done']) $(v).hidden = v !== id;
  S.view = id;
  scrollTo(0, 0);
}

// One extra history entry sits on top while a screen must catch the back button.
function needEntry(on) {
  if (on && !S.pushed) { history.pushState('co2', ''); S.pushed = true; }
  if (!on && S.pushed) { S.pushed = false; S.ignorePop = true; history.back(); }
}

addEventListener('popstate', () => {
  if (S.ignorePop) { S.ignorePop = false; return; }
  S.pushed = false;
  if (S.view === 'setup') return renderHome();
  if (S.view === 'run') {
    if (S.ready) return cancelRun();
    needEntry(true);
    if (S.mode !== 'test') {
      setAlert('back-on-run', true);
      clearTimeout(S.backTimer);
      S.backTimer = setTimeout(() => setAlert('back-on-run', false), 5000);
    }
  }
  if (S.view === 'done') {
    if (S.mode === 'warmup' || S.mode === 'sprint') return renderHome();   // nothing to answer on this screen
    needEntry(true);
    if (S.mode === 'test' && $('test-save').hidden) return;   // the too-short or too-long line stays
    $('rate-hint').textContent = copy(S.mode === 'test' ? 'back-on-result' : 'back-on-done');
    $('rate-hint').hidden = false;
  }
});

// ---------- home ----------

const tableLine = t => {
  const r = rests(t);
  return r[0] > r.at(-1) ? `Rests ${fmt(r[0])} down to ${fmt(r.at(-1))}.` : `Rests ${fmt(r[0])}.`;
};

function outcomeText(e) {
  if (e.stopped) return copy('outcome-stopped', { n: e.completedRounds + e.earlyRounds.length + 1 });
  const early = e.earlyRounds.length;
  if (early) return copy(early === 1 ? 'outcome-early' : 'outcome-early-many', { n: early });
  return copy('outcome-complete', { n: e.completedRounds, total: e.table.rounds });
}

function renderHome(toastKey) {
  S.plan = plan(S.log, Date.now());
  if (S.plan.needsBaseline) return showSetup();
  const p = S.plan;
  const sessions = S.log.filter(e => e.type === 'session').reverse();

  $('today-summary').textContent = `Hold ${fmt(p.table.hold)}, ${p.table.rounds} rounds. ${tableLine(p.table)}`;
  const delta = (kind, d) => copy(`${kind}-${d < 0 ? 'shorter' : d > 0 ? 'longer' : 'same'}`, { n: Math.abs(d) });
  const why = [];
  if (sessions.length) {
    why.push(delta('rest', p.restDeltaS));
    if (p.holdDeltaS) why.push(delta('hold', p.holdDeltaS));
  }
  for (const r of p.reasons) {
    // the "-flat" wording does not say that the rests are longer: used when they are not
    const flat = p.restDeltaS <= 0 && copyEl(`[data-reason="${r.code}-flat"]`);
    why.push((flat || copyEl(`[data-reason="${r.code}"]`)).textContent);
  }
  $('today-why').textContent = why.join(' ');
  $('retest').hidden = !p.retestDue;
  $('rest-day').hidden = !restDay(S.log, Date.now());

  $('history-empty').hidden = sessions.length > 0;
  $('history-list').replaceChildren(...sessions.map(e => {
    const li = $('history-item').content.cloneNode(true);
    const r = rests(e.table);
    li.querySelector('.h-date').textContent =
      new Date(e.at).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
    li.querySelector('.h-table').textContent =
      `Hold ${fmt(e.table.hold)}, rests ${fmt(r[0])}${r[0] > r.at(-1) ? ' down' : ''}`;
    li.querySelector('.h-result').textContent = outcomeText(e);
    li.querySelector('.h-rating').textContent =
      document.querySelector(`[data-rating="${e.rating}"] b`)?.textContent ?? copy('rating-none');
    return li;
  }));

  clearTimeout(S.toastTimer);
  $('home-toast').hidden = !toastKey;
  if (toastKey) {
    S.homeAt = Date.now();
    $('home-toast').textContent = copy(toastKey);
    S.toastTimer = setTimeout(() => { $('home-toast').hidden = true; }, 5000);
  }
  needEntry(false);
  show('home');
}

// ---------- setup ----------

function showSetup() {
  $('setup-back').hidden = !hasBaseline();
  $('baseline-input').value = '';
  $('baseline-preview').textContent = '';
  needEntry(hasBaseline());   // back goes home when there is a home to go to
  show('setup');
}

// seconds when the text is a max hold in range, else the line to show
function readBaseline() {
  const text = $('baseline-input').value.trim();
  const s = parseDuration(text);
  if (s === null) return { line: text ? copy('baseline-bad') : '' };
  if (s < BASELINE_MIN || s > BASELINE_MAX) return { line: copy('baseline-range') };
  return { seconds: s, line: `Max hold: ${fmt(s)}` };
}

function saveBaseline(seconds, source, errorEl) {
  try {
    append({ type: 'baseline', at: Date.now(), seconds, source });
  } catch {
    errorEl.textContent = $('save-error').textContent;
    errorEl.hidden = false;
    return;
  }
  renderHome('toast-baseline');
}

// ---------- audio, vibration, wake lock ----------

function setAlert(key, on) {
  S.alerts[on ? 'add' : 'delete'](key);
  const first = ALERTS.find(k => S.alerts.has(k));
  $('run-alert').hidden = !first;
  if (first) $('run-alert').textContent = copy(first);
}

// Called inside the Start tap. Resolves when the sound is on, or the alert shows.
function audioOn() {
  const AC = window.AudioContext;
  if (!AC) return Promise.resolve(setAlert('run-alert-no-sound', true));
  if (!S.ctx) {
    S.ctx = new AC();
    S.ctx.onstatechange = () => {
      if (S.view === 'run') setAlert('run-alert-sound-off', S.ctx.state !== 'running');
    };
  }
  return S.ctx.resume().then(
    () => setAlert('run-alert-no-sound', S.ctx.state !== 'running'),
    () => setAlert('run-alert-no-sound', true));
}

function cue(type, delayS) {
  const ctx = S.ctx;
  if (ctx && ctx.state === 'running') {
    for (const [freq, off, len] of SOUNDS[type]) {
      const at = ctx.currentTime + delayS + off;
      const osc = ctx.createOscillator(), gain = ctx.createGain();
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(0.6, at + 0.005);   // 5 ms ramps: no clicks
      gain.gain.setValueAtTime(0.6, at + len - 0.005);
      gain.gain.linearRampToValueAtTime(0, at + len);
      osc.connect(gain).connect(ctx.destination);
      osc.start(at);
      osc.stop(at + len);
      S.nodes.add(osc);
      osc.onended = () => S.nodes.delete(osc);
    }
  }
  if (BUZZ[type] && navigator.vibrate) {
    S.buzzTimers.push(setTimeout(() => navigator.vibrate(BUZZ[type]), delayS * 1000));
  }
}

function cancelCues() {
  for (const osc of S.nodes) { osc.onended = null; osc.stop(); }
  S.nodes.clear();
  S.buzzTimers.forEach(clearTimeout);
  S.buzzTimers = [];
}

async function lockOn() {
  if (S.lock) return;
  try {
    S.lock = await navigator.wakeLock.request('screen');   // throws when the API is missing or refused
    S.lock.onrelease = () => { S.lock = null; };
    setAlert('run-alert-screen', false);
    if (S.view !== 'run') lockOff();                        // the run ended while the request was open
  } catch {
    if (S.view === 'run') setAlert('run-alert-screen', true);
  }
}

function lockOff() {
  S.lock?.release().catch(() => {});
  S.lock = null;
}

// The app left the screen: timers and sound are not reliable there.
// A session pauses (in HOLD this ends the hold early). A lead-in or a max hold test is cancelled.
function leftScreen() {
  if (S.view !== 'run') return;
  if (!S.run || S.mode === 'test') return cancelRun();
  if (S.run.pausedAt !== null) return;
  const now = Date.now();
  S.run = pause(S.run, now);
  jump(now);
  setAlert('run-alert-paused', true);
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return leftScreen();
  if (S.view === 'home') return renderHome();   // the app stayed open: a new day can change the plan
  if (S.view !== 'run') return;
  lockOn();
  S.ctx?.resume().catch(() => {});
  tick();                                        // can end the run
  if (S.view === 'run') render(Date.now());      // jump to the correct phase and time at once
});

// "Tap to turn on sound."
$('run').addEventListener('pointerdown', () => {
  if (S.ctx && S.ctx.state !== 'running') S.ctx.resume().catch(() => {});
});
$('run').addEventListener('contextmenu', e => e.preventDefault());   // long press must not open a menu

// ---------- runner ----------

function begin(mode) {
  S.mode = mode;
  S.planned = S.plan;
  S.run = null;
  S.ready = Date.now() + READY_MS;
  S.alerts.clear();
  setAlert('', false);
  needEntry(true);
  show('run');
  const t0 = S.ready - READY_MS;
  audioOn().then(() => {   // one tick per second of the lead-in, on the audio clock
    for (let i = 0; i < READY_MS / 1000; i++) {
      const delay = t0 + i * 1000 - Date.now();
      if (S.ready && delay > -200) cue('tick', Math.max(0, delay) / 1000);
    }
  });
  lockOn();
  S.timer = setInterval(tick, 100);
  frame();
}

// Lead-in -> run, and run -> done. Safe to call at any time and from both loops.
function advance(now) {
  if (S.ready && now >= S.ready) {
    S.run = S.mode === 'warmup' ? startWarmup(S.ready) : S.mode === 'sprint' ? startSprints(S.ready)
      : startRun(S.mode === 'test' ? TEST_TABLE : S.planned.table, S.ready);
    S.ready = null;
    S.lastE = 0;
    cue(S.run.phases[0].kind, 0);   // the cue at 0: cuesBetween starts after 0
  }
  if (S.run && snapshot(S.run, now).done) {
    scheduleCues(now);   // the done cue
    ({ session: finish, test: endTest, warmup: endWarmup, sprint: endSprints })[S.mode](now);
  }
}

function scheduleCues(now) {
  if (!S.run || S.run.pausedAt !== null) return;
  const e = elapsed(S.run, now);
  const toE = e + LOOKAHEAD_MS;
  if (toE <= S.lastE) return;
  for (const c of cuesBetween(S.run, S.lastE, toE)) {
    if (c.atE < e - STALE_CUE_MS) continue;   // the page was asleep: no burst of old cues
    cue(c.type, Math.max(0, c.atE - e) / 1000);
  }
  S.lastE = toE;
}

function tick() {
  const now = Date.now();
  advance(now);
  scheduleCues(now);
}

function frame() {
  const now = Date.now();
  advance(now);
  if (S.view !== 'run') return;
  render(now);
  S.raf = requestAnimationFrame(frame);
}

// After skip or pause: drop what was scheduled, play a cue that is due exactly now, continue from here.
function jump(now) {
  cancelCues();
  const e = elapsed(S.run, now);
  for (const c of cuesBetween(S.run, e - 1, e)) cue(c.type, 0);
  S.lastE = e;
}

function endLoops() {
  clearInterval(S.timer);
  cancelAnimationFrame(S.raf);
  clearTimeout(S.backTimer);
  pressEnd();
  lockOff();
  S.ready = null;
  S.run = null;
}

function finish(now) {
  const s = snapshot(S.run, now);
  S.entry = {
    type: 'session', at: S.run.startedAt,
    planLevel: S.planned.level, planHold: S.planned.table.hold, planFirstRest: S.planned.table.firstRest,
    table: S.run.table, completedRounds: s.completedRounds, earlyRounds: s.earlyRounds,
    stopped: S.run.stoppedAt !== null, rating: null,
  };
  // Saved now, without a rating: if he closes the app on the rating screen, the session still counts.
  S.saved = true;
  try { append(S.entry); } catch { S.saved = false; }
  endLoops();
  showDone(outcomeText(S.entry), S.entry.stopped ? 'rate-stopped' : 'rate-finished');
  $('save-error').hidden = S.saved;
}

function endTest(now) {
  S.seconds = Math.floor((elapsed(S.run, now) - S.run.phases[1].start) / 1000);
  cancelCues();
  endLoops();
  showDone('Max hold test', 'test-result');
  $('test-result-value').textContent = fmt(S.seconds);
  const bad = S.seconds < BASELINE_MIN ? 'test-too-short' : S.seconds > BASELINE_MAX ? 'test-too-long' : null;
  $('test-save').hidden = !!bad;
  if (bad) { $('rate-hint').textContent = copy(bad); $('rate-hint').hidden = false; }
}

// Nothing is saved: a warm-up is not a session and never changes the plan.
function endWarmup() {
  endLoops();
  showDone(copy('warmup-done'), 'warmup-result');
}

// Nothing is saved: the drill never changes the table plan.
function endSprints() {
  endLoops();
  showDone(copy('sprint-done'), 'sprint-result');
}

function showDone(outcome, group) {
  $('done-outcome').textContent = outcome;
  for (const g of ['rate-finished', 'rate-stopped', 'test-result', 'warmup-result', 'sprint-result']) $(g).hidden = g !== group;
  $('rate-hint').hidden = true;
  $('save-error').hidden = true;
  S.doneAt = Date.now();
  show('done');
}

// Cancel in the lead-in, or Cancel test. Nothing is saved.
function cancelRun() {
  cancelCues();
  endLoops();
  if (S.mode === 'test') showSetup(); else renderHome();
}

function render(now) {
  const el = $('run');
  const test = S.mode === 'test';
  let phase, word, count, progress = 0, round = test ? 'Max hold test' : '', pace = '', note = '';
  let labels = { stop: test ? 'Cancel test' : copy('label-stop') };

  if (S.ready) {
    phase = 'ready';
    word = copy('ready-word');
    count = String(Math.min(3, Math.max(1, Math.ceil((S.ready - now) / 1000))));
    labels = { stop: copy('ready-cancel') };
  } else if (S.mode === 'warmup') {
    const v = warmupView(S.run, now);
    if (v.done) return;
    phase = 'breathe';   // the surface colours and the wave
    word = copy(`warmup-step-${v.step}`);
    count = fmt(Math.ceil(v.remainingMs / 1000));
    progress = v.progress;   // in step 1 the water rises and falls with the breath
    round = copy('warmup-round', { n: v.step, total: v.steps });
    pace = v.breath ? copy(`warmup-${v.breath}`) : '';
    note = copy(`warmup-${v.key}`);
    labels.pause = copy(S.run.pausedAt !== null ? 'label-resume' : 'label-pause');
    labels.skip = copy('label-next');
  } else {
    const s = snapshot(S.run, now);
    if (s.done) return;
    const p = S.run.phases[(s.round - 1) * 2 + (s.kind === 'hold' ? 1 : 0)];
    const len = p.end - p.start;
    phase = s.kind;
    const sprint = S.mode === 'sprint';
    word = sprint && s.kind === 'hold' ? copy('sprint-word') : s.kind.toUpperCase();
    if (test && s.kind === 'hold') {
      const up = Math.floor((len - s.remainingMs) / 1000);
      count = fmt(up);
      progress = Math.min(1, up / BASELINE_MAX);
    } else {
      count = fmt(Math.ceil(s.remainingMs / 1000));
      progress = 1 - s.remainingMs / len;
    }
    const next = S.run.phases[(s.round - 1) * 2 + (s.kind === 'hold' ? 2 : 1)];
    if (test) note = s.kind === 'breathe' ? copy('note-test-breathe') : '';
    else if (sprint) note = copy(`sprint-note-${s.kind}`);
    else note = next ? copy(`note-next-${next.kind}`, { t: fmt((next.end - next.start) / 1000) }) : copy('note-last-hold');
    if (!test) {
      round = sprint
        ? copy('sprint-round', { set: Math.ceil(s.round / SPRINT.reps), sets: SPRINT.sets, n: (s.round - 1) % SPRINT.reps + 1, total: SPRINT.reps })
        : `${s.round} / ${s.rounds}`;
      labels.pause = copy(S.run.pausedAt !== null ? 'label-resume' : s.kind === 'hold' ? 'label-pause-hold' : 'label-pause');
      labels.skip = copy(s.kind === 'hold' ? 'label-breathe-now' : 'label-hold-start');
    }
  }

  if (el.dataset.phase !== phase) el.dataset.phase = phase;
  el.toggleAttribute('data-paused', !!S.run && S.run.pausedAt !== null);
  if (S.mode === 'session') delete el.dataset.mode; else if (el.dataset.mode !== S.mode) el.dataset.mode = S.mode;
  el.style.setProperty('--progress', progress.toFixed(4));
  setText($('phase'), word);
  setText($('countdown'), count);
  $('countdown').toggleAttribute('data-long', count.length === 5);
  setText($('round'), round);
  setText($('pace'), pace);
  $('pace').hidden = !pace;
  setText($('run-note'), note);
  $('run-note').hidden = !note;
  for (const id in labels) setText($(`${id}-label`), labels[id]);
  $('test-tap').hidden = !(test && phase === 'hold');
}

// ---------- controls ----------

const kindNow = () => (S.run ? snapshot(S.run, Date.now()).kind : null);

// Press-and-hold: every control during HOLD, Stop during BREATHE. Cancel and Cancel test are plain taps.
const guarded = id => !S.ready && S.mode !== 'test' && (id === 'stop' || kindNow() === 'hold');

const ACTIONS = {
  pause() {
    const now = Date.now();
    setAlert('run-alert-paused', false);
    if (S.run.pausedAt !== null) { S.run = resume(S.run, now); return; }
    S.run = pause(S.run, now);
    jump(now);
  },
  skip() {
    const now = Date.now();
    setAlert('run-alert-paused', false);
    S.run = (S.mode === 'warmup' ? skipStep : skip)(resume(S.run, now), now);   // a skip while paused also resumes
    jump(now);
  },
  stop() {
    if (S.ready && tooSoon(S.ready - READY_MS)) return;   // the second tap of a double tap on Start
    if (S.ready || S.mode !== 'session') return cancelRun();   // a test or a warm-up saves nothing
    const now = Date.now();
    S.run = stop(S.run, now);
    cancelCues();
    finish(now);
  },
};

function pressStart(btn, id) {
  const t0 = Date.now();
  const step = () => {
    const f = Math.min(1, (Date.now() - t0) / HOLD_MS);
    btn.style.setProperty('--hold', f.toFixed(3));
    if (f < 1) { S.press.raf = requestAnimationFrame(step); return; }
    pressEnd();
    S.swallow = true;              // the click that follows this press must do nothing
    if (guarded(id)) ACTIONS[id]();   // not when the phase changed under the finger: the label now means something else
  };
  S.press = { btn, raf: 0 };
  step();
}

function pressEnd() {
  if (!S.press) return;
  cancelAnimationFrame(S.press.raf);
  S.press.btn.style.removeProperty('--hold');
  S.press = null;
}

for (const id of ['pause', 'skip', 'stop']) {
  const btn = $(id);
  btn.style.touchAction = 'none';   // a small finger move must not cancel the press
  btn.addEventListener('pointerdown', () => {
    S.swallow = false;
    S.downKind = kindNow();
    pressEnd();
    if (guarded(id)) pressStart(btn, id);
  });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) btn.addEventListener(ev, pressEnd);
  btn.addEventListener('click', e => {
    if (S.swallow) { S.swallow = false; return; }
    if (S.view !== 'run') return;
    if (e.detail !== 0 && kindNow() !== S.downKind) return;   // the phase changed under the finger: the label means something else now
    // detail 0 = keyboard or screen reader: these cannot press and hold, and are not a stray thumb
    if (!guarded(id) || e.detail === 0) ACTIONS[id]();
  });
}

$('test-tap').addEventListener('click', () => { if (S.run && kindNow() === 'hold') endTest(Date.now()); });

// ---------- buttons outside the run ----------

$('start').addEventListener('click', () => { if (!tooSoon(S.homeAt)) begin('session'); });
$('test-start').addEventListener('click', () => { if (!tooSoon(S.homeAt)) begin('test'); });
$('retest-btn').addEventListener('click', () => { if (!tooSoon(S.homeAt)) showSetup(); });
$('warmup').addEventListener('click', () => { if (!tooSoon(S.homeAt)) begin('warmup'); });
$('warmup-ok').addEventListener('click', () => { if (!tooSoon(S.doneAt)) renderHome(); });
$('sprint').addEventListener('click', () => { if (!tooSoon(S.homeAt)) begin('sprint'); });
$('sprint-ok').addEventListener('click', () => { if (!tooSoon(S.doneAt)) renderHome(); });
$('setup-back').addEventListener('click', () => renderHome());

$('baseline-input').addEventListener('input', () => { $('baseline-preview').textContent = readBaseline().line; });
$('baseline-save').addEventListener('click', () => {
  const b = readBaseline();
  $('baseline-preview').textContent = b.line || copy('baseline-bad');
  if (b.seconds !== undefined) saveBaseline(b.seconds, 'entered', $('baseline-preview'));
});

for (const btn of document.querySelectorAll('[data-rating]')) {
  btn.addEventListener('click', () => {
    if (tooSoon(S.doneAt)) return;
    try {   // the rated entry replaces the unrated one that finish() saved
      store([...(S.saved ? S.log.slice(0, -1) : S.log), { ...S.entry, rating: btn.dataset.rating }]);
    } catch {
      $('save-error').hidden = false;
      return;
    }
    renderHome('toast-session');
  });
}

$('test-save').addEventListener('click', () => { if (!tooSoon(S.doneAt)) saveBaseline(S.seconds, 'test', $('save-error')); });
$('test-discard').addEventListener('click', () => { if (!tooSoon(S.doneAt)) renderHome(); });

// ---------- boot ----------

S.log = load();
if (history.state === 'co2') { S.ignorePop = true; history.back(); }   // a reload left our extra entry on top
renderHome();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
