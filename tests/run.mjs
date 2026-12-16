// tests/run.mjs — Pixel Atelier acceptance tests.
// Run: node tests/run.mjs
//
// Covers: every legal action, invalid-action reasons, scoring components,
// terminal states, serialization/migration, deterministic replay (property),
// malformed-command fuzz, content validators, golden sessions, tie-breaks.

import { RNG, hashString } from '../js/rng.js';
import * as rules from '../js/rules.js';
import {
  validateAllShipped, dailyContent, practiceContent, challengeContent,
  lessonContent, LESSONS, JOURNEY, generateArt, getArt, validateContent, DAILY_FRESH_FROM,
  SHELVES, shelfPictures, allShelfPictures, shelfContent, pieceContent, inSeason, STUDIO_ARTS,
} from '../js/content.js';
import { defaultData, normalizeData, mergeData, recordRound, filmFrom, filmCommands } from '../js/progress.js';
import { Session, boardEntryFromSession, compareBoardEntries } from '../js/session.js';

let passed = 0, failed = 0;
const failures = [];
function ok(cond, name) {
  if (cond) { passed++; }
  else { failed++; failures.push(name); console.error('FAIL:', name); }
}
function eq(a, b, name) { ok(a === b, `${name} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`); }
function section(name) { console.log(`\n== ${name}`); }

// Tiny deterministic content for rule tests.
function testContent(overrides = {}) {
  return {
    id: 'test', version: 1, seed: 'test',
    width: 4, height: 3,
    palette: ['#000000', '#111111', '#222222'],
    // 0 0 1 1 / 0 0 1 1 / 2 2 2 2  (regions: bg 4, c1 4, c2 4)
    targets: [0, 0, 1, 1, 0, 0, 1, 1, 2, 2, 2, 2],
    ruleset: {
      errorPrevention: true, tools: { brush: true, drag: true, region: true },
      allowUndo: true, moveLimit: null, timeLimitMs: null, errorLimit: null, sequence: false,
    },
    par: { timeMs: 60000, actions: 20 },
    meta: { title: 'Test', mode: 'practice', ranked: false },
    ...overrides,
  };
}

function fillAll(session) {
  const s = session.state;
  for (let i = 0; i < s.targets.length; i++) {
    if (!s.filled[i]) {
      session.select(s.targets[i]);
      const r = session.fill(i, s.targets[i], 'brush');
      if (!r.ok) throw new Error(`fillAll failed at ${i}: ${r.reason}`);
    }
  }
}

// ---------------------------------------------------------------------------
section('rules: legal actions + invalid reasons');
{
  const s = new Session(testContent());
  eq(s.state.status, 'ready', 'initial status ready');
  let r = s.fill(0, 0, 'brush');
  eq(r.ok, false, 'fill before start rejected');
  eq(r.reason, 'not-active', 'reason not-active');
  s.start();
  eq(s.state.status, 'active', 'start activates');

  r = s.fill(99, 0, 'brush'); eq(r.reason, 'out-of-bounds', 'oob');
  r = s.fill(0, 7, 'brush'); eq(r.reason, 'bad-color', 'bad color');
  r = s.fill(2, 0, 'brush'); eq(r.reason, 'wrong-color', 'wrong color w/ prevention');
  r = s.fill(0, 0, 'brush'); ok(r.ok, 'legal brush fill');
  eq(s.state.stats.correct, 1, 'correct counted');
  eq(s.state.stats.actions, 1, 'action counted');
  r = s.fill(0, 0, 'brush'); eq(r.reason, 'already-filled', 'double fill rejected');

  // Region tool.
  s.select(1);
  r = s.fill(2, 1, 'region'); ok(r.ok, 'region fill ok');
  eq(s.state.stats.correct, 5, 'region filled 4 cells');
  eq(s.state.stats.actions, 2, 'region = one action');
  r = s.fill(8, 1, 'region'); eq(r.reason, 'region-color-mismatch', 'region wrong color rejected');

  // Region tool disabled.
  const s2 = new Session(testContent({ ruleset: { ...testContent().ruleset, tools: { brush: true, drag: true, region: false } } }));
  s2.start();
  r = s2.fill(0, 0, 'region'); eq(r.reason, 'tool-disabled', 'region disabled rejected');

  // Tick + time.
  r = s.advanceTime(500);
  ok(r.ok, 'tick ok');
  eq(s.state.elapsedMs, 500, 'elapsed accumulates (quantized)');
  r = s.advanceTime(Number.NaN); eq(r.ok, false, 'NaN tick rejected');

  // Pause/resume gating.
  s.pause();
  r = s.fill(8, 2, 'brush'); eq(r.reason, 'not-active', 'fill while paused rejected');
  s.resume();
  r = s.fill(8, 2, 'brush'); ok(r.ok, 'fill after resume');

  // Undo.
  const before = s.state.stats.correct;
  r = s.undo(); ok(r.ok, 'undo ok');
  eq(s.state.stats.correct, before - 1, 'undo reverts correct');
  eq(s.state.filled[8], 0, 'undo clears cell');

  // A hint taken after a fill survives undoing that fill — the hint penalty
  // must not be refundable by rolling the board back.
  r = s.fill(8, 2, 'brush'); ok(r.ok, 'fill again before hint');
  const hintsBefore = s.state.stats.hints;
  s.hint();
  eq(s.state.stats.hints, hintsBefore + 1, 'hint counted');
  const undosBefore = s.state.stats.undos;
  s.undo();
  eq(s.state.stats.hints, hintsBefore + 1, 'undo keeps the hint count');
  eq(s.state.stats.undos, undosBefore + 1, 'undo counts itself');

  // Hint uses the legal-action API.
  r = s.hint();
  ok(r.ok && r.events[0].hint, 'hint returns an action');
  const h = r.events[0].hint;
  if (h.type === 'fill') {
    const v = s.fill(h.cell, h.color, h.tool);
    ok(v.ok, 'hinted action is legal');
  }

  // Idempotency by command id.
  const s3 = new Session(testContent());
  s3.start();
  const cmd = { id: 'abc', type: 'fill', cell: 0, color: 0, tool: 'brush' };
  const a = s3.dispatch({ ...cmd });
  const b = s3.dispatch({ ...cmd });
  ok(a.ok && b.ok && b.deduped, 'duplicate command id deduped');
  eq(s3.state.stats.correct, 1, 'deduped command applied once');
}

// ---------------------------------------------------------------------------
section('practice: fill a number across disconnected cells');
{
  const content = testContent({
    targets: [0, 1, 0, 1, 0, 0, 0, 0, 1, 2, 2, 2],
    ruleset: { ...testContent().ruleset, tools: { ...testContent().ruleset.tools, wand: true } },
  });
  const session = new Session(content);
  session.start();
  eq(session.fill(1, 1, 'wand').ok, false, 'wand respects selected number');
  session.select(1);
  eq(rules.regionAt(session.state, 1).length, 1, 'region reaches only one of three disconnected cells');
  eq(session.fill(1, 1, 'wand').ok, true, 'wand accepts selected number');
  eq(rules.remainingForColor(session.state, 1), 0, 'wand reaches the other disconnected cells');
  eq(rules.remainingForColor(session.state, 2), 3, 'wand leaves all other numbers available');
  eq(session.state.stats.actions, 1, 'whole color costs one action');
  eq(session.state.stats.regionFills, 0, 'wand earns no connected-region bonus');
  const restored = Session.restore(session.snapshot());
  eq(rules.hashState(restored.state), rules.hashState(session.state), 'snapshot restores the bulk fill');
  eq(restored.undo().ok, true, 'undo restores the whole number in one step');
  eq(rules.remainingForColor(restored.state, 1), 3, 'undo restores all three disconnected cells');
  eq(Session.verify(restored.envelope(), content).ok, true, 'wand and undo replay with the same hash');
  const ranked = new Session({ ...content, meta: { ...content.meta, ranked: true } });
  ranked.start();
  ranked.select(1);
  eq(ranked.fill(1, 1, 'wand').reason, rules.INVALID.TOOL_DISABLED, 'ranked games reject the wand');
  const old = new Session(testContent());
  old.start();
  old.select(1);
  eq(old.fill(2, 1, 'wand').reason, rules.INVALID.TOOL_DISABLED, 'archived content without the flag keeps its tools');
}

section('rules: error prevention off + error limit terminal');
{
  const c = testContent({
    ruleset: { errorPrevention: false, tools: { brush: true, drag: true, region: true }, allowUndo: true, moveLimit: null, timeLimitMs: null, errorLimit: 2, sequence: false },
  });
  const s = new Session(c);
  s.start();
  let r = s.fill(2, 0, 'brush'); // wrong (target 1)
  ok(r.ok, 'wrong fill commits when prevention off');
  eq(s.state.stats.errors, 1, 'error counted');
  eq(s.state.filled[2], 0, 'wrong cell stays unfinished');
  eq(s.state.wrong[2], 1, 'wrong marker set');
  r = s.fill(2, 1, 'brush'); // repaint correctly
  ok(r.ok, 'repaint wrong cell ok');
  eq(s.state.stats.correct, 1, 'repaint counts correct');
  s.fill(0, 1, 'brush'); // error 2 → error limit
  eq(s.state.status, 'failed', 'error limit fails round');
  eq(s.state.terminalReason, 'error-limit', 'terminal reason error-limit');
  r = s.fill(3, 1, 'brush');
  eq(r.reason, 'terminal', 'no actions after terminal');
}

// ---------------------------------------------------------------------------
section('rules: move limit + time limit + sequence');
{
  const base = testContent();
  const cells = base.width * base.height;
  const c = testContent({ ruleset: { ...base.ruleset, moveLimit: cells, tools: { brush: true, drag: true, region: false } } });
  const s = new Session(c);
  s.start();
  s.fill(0, 1, 'brush'); // wasted? no — wrong color rejected (prevention on). Use an error instead.
  // prevention on → rejection doesn't consume actions. Undo consumes none. So fill all but one, then waste via select (not an action)…
  // Instead: exact-limit ruleset means filling every cell exactly completes at the limit.
  for (let i = 0; i < cells; i++) {
    if (!s.state.filled[i]) { s.select(s.state.targets[i]); s.fill(i, s.state.targets[i], 'brush'); }
  }
  eq(s.state.status, 'complete', 'exact move limit completes');

  const c2 = testContent({ ruleset: { ...base.ruleset, moveLimit: 4, tools: { brush: true, drag: true, region: false } } });
  const s2 = new Session(c2);
  s2.start();
  for (let i = 0; i < 4; i++) { s2.select(s2.state.targets[i]); s2.fill(i, s2.state.targets[i], 'brush'); }
  eq(s2.state.status, 'failed', 'move limit fails incomplete round');
  eq(s2.state.terminalReason, 'move-limit', 'reason move-limit');

  const c3 = testContent({ ruleset: { ...base.ruleset, timeLimitMs: 1000 } });
  const s3 = new Session(c3);
  s3.start();
  s3.advanceTime(1200);
  eq(s3.state.status, 'failed', 'time limit fails round');
  eq(s3.state.terminalReason, 'time-limit', 'reason time-limit');

  const c4 = testContent({ ruleset: { ...base.ruleset, sequence: true, tools: { brush: true, drag: true, region: false } } });
  const s4 = new Session(c4);
  s4.start();
  eq(s4.state.seqColor, 0, 'sequence starts at color 0');
  let r = s4.fill(8, 2, 'brush');
  eq(r.reason, 'color-locked', 'sequence locks later colors');
  for (let i = 0; i < 8; i++) { if (!s4.state.filled[i]) s4.fill(i, 0, 'brush'); }
  eq(s4.state.seqColor, 1, 'sequence advances to color 1');
  r = s4.select(2);
  eq(r.ok, false, 'sequence select locked');
}

// ---------------------------------------------------------------------------
section('rules: scoring components are integers and itemized');
{
  const s = new Session(testContent());
  s.start();
  fillAll(s);
  eq(s.state.status, 'complete', 'fillAll completes');
  const f = s.state.final;
  ok(Number.isInteger(f.total), 'total is integer');
  eq(f.base, 12 * 10, 'base = cells × 10');
  eq(f.completionBonus, 1000, 'completion bonus');
  ok(f.comboBonus > 0, 'combo bonus positive');
  ok(f.timeBonus >= 0 && f.timeBonus <= 500, 'time bonus within bounds');
  eq(f.total, Math.max(0, f.base + f.comboBonus + f.regionBonus + f.completionBonus + f.timeBonus - f.errorPenalty - f.hintPenalty), 'total sums components');
  eq(f.progressPct, 100, 'progress 100');
}

// ---------------------------------------------------------------------------
section('rules: serialization round-trip + migration guard');
{
  const s = new Session(testContent());
  s.start();
  s.fill(0, 0, 'brush');
  const snap = rules.serialize(s.state);
  const restored = rules.deserialize(snap);
  eq(rules.hashState(restored), rules.hashState(s.state), 'serialize→deserialize hash stable');
  let threw = false;
  try { rules.deserialize({ ...snap, v: 999 }); } catch { threw = true; }
  ok(threw, 'future version rejected');
}

// ---------------------------------------------------------------------------
section('replay: same version+seed+commands → identical hashes (property)');
{
  const rng = new RNG('property');
  for (let iter = 0; iter < 12; iter++) {
    const content = practiceContent(['calm', 'standard', 'expert'][iter % 3], `prop-${iter}`);
    const run = () => {
      const s = new Session(content, { sessionId: 'prop' });
      s.start();
      const r2 = new RNG(`cmds-${iter}`);
      let steps = r2.int(20, 120);
      while (steps-- > 0 && !rules.isTerminal(s.state)) {
        const la = rules.legalActions(s.state);
        if (!la.colors.length) break;
        const pick = r2.pick(la.colors);
        const cells = rules.legalTargetsForColor(s.state, pick.color);
        const cell = r2.pick(cells);
        s.select(pick.color);
        if (r2.chance(0.3) && la.tools.region) s.fill(cell, pick.color, 'region');
        else s.fill(cell, pick.color, 'brush');
        if (r2.chance(0.1)) s.undo();
        if (r2.chance(0.05)) s.hint();
        s.advanceTime(300);
      }
      return s;
    };
    const a = run();
    const envA = a.envelope();
    const b = run();
    eq(rules.hashState(a.state), rules.hashState(b.state), `replay deterministic iter ${iter}`);
    const verdict = Session.verify(envA, content);
    ok(verdict.ok, `envelope verifies iter ${iter}${verdict.ok ? '' : ' — ' + verdict.error}`);
  }
}

// ---------------------------------------------------------------------------
section('fuzz: malformed commands never hang or corrupt');
{
  const rng = new RNG('fuzz');
  const content = testContent();
  for (let i = 0; i < 2000; i++) {
    const s = new Session(content);
    s.start();
    const weird = [
      { type: 'fill', cell: -1, color: 0 },
      { type: 'fill', cell: 1e9, color: 0 },
      { type: 'fill', cell: 'x', color: 0 },
      { type: 'fill', cell: 0, color: -5 },
      { type: 'fill', cell: 0, color: 0, tool: 'laser' },
      { type: 'tick', dtMs: -50 },
      { type: 'tick', dtMs: 1e12 },
      { type: 'tick', dtMs: 'fast' },
      { type: 'select', color: null },
      { type: 'bogus' },
      null, undefined, 42, 'fill',
      { type: 'fill' },
      { type: 'undo' },
    ];
    const cmd = rng.pick(weird);
    const r = s.dispatch(cmd ? { ...cmd } : cmd);
    ok(r !== undefined, `fuzz ${i} returned`);
    ok(rules.hashState(s.state).length > 0, `fuzz ${i} state hashable`);
  }
  ok(true, 'fuzz batch completed without hang');
}

// ---------------------------------------------------------------------------
section('content: all shipped content validates');
{
  const problems = validateAllShipped();
  eq(problems.length, 0, `validators clean (${problems.slice(0, 3).join('; ')})`);
  eq(JOURNEY.length, 42, '42 journey stages');
  // Daily determinism.
  const d1 = dailyContent('2026-08-17');
  const d2 = dailyContent('2026-08-17');
  eq(JSON.stringify(d1.targets), JSON.stringify(d2.targets), 'daily immutable for a date');
  ok(d1.id !== dailyContent('2026-08-18').id, 'daily differs by date');
  // A new picture each day: from DAILY_FRESH_FROM every daily is generated for
  // its date (never an authored art, never a repeat); earlier dailies are unchanged.
  eq(DAILY_FRESH_FROM, '2026-12-06', 'fresh-daily cutover date');
  const authored = new Set(['sprout', 'mug', 'rocket', 'fish', 'shroom', 'owl', 'boat', 'planet'].map((id) => {
    const a = getArt(id);
    return `${a.w}x${a.h}:${a.rows.map((r) => [...r.padEnd(a.w, '.')].map((ch) => a.map[ch]).join('')).join('')}`;
  }));
  let legacyArt = 0;
  for (let i = 0; i < 80; i++) {
    const day = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
    const c = dailyContent(day);
    if (authored.has(`${c.width}x${c.height}:${c.targets.join('')}`)) legacyArt++;
  }
  ok(legacyArt > 0, 'dailies before the cutover still include authored arts (unchanged)');
  const seen = new Set();
  let prevTargets = '';
  for (let i = 0; i < 60; i++) {
    const day = new Date(Date.UTC(2026, 11, 6 + i)).toISOString().slice(0, 10);
    const c = dailyContent(day);
    const sig = `${c.width}x${c.height}:${c.targets.join('')}`;
    ok(c.seed === `daily:${day}`, `fresh daily ${day} seeded by date`);
    ok(!authored.has(sig), `fresh daily ${day} is not an authored art`);
    ok(!seen.has(sig), `fresh daily ${day} is a picture not seen on an earlier day`);
    ok(sig !== prevTargets, `fresh daily ${day} differs from the day before`);
    eq(validateContent(c, []).length, 0, `fresh daily ${day} validates`);
    eq(JSON.stringify(dailyContent(day).targets), JSON.stringify(c.targets), `fresh daily ${day} deterministic`);
    seen.add(sig); prevTargets = sig;
  }
  // The day before the cutover still follows the old rule (pinned).
  eq(dailyContent('2026-12-05').id, 'daily-2026-12-05', 'pre-cutover daily id kept');
  // Generator determinism.
  eq(hashString(JSON.stringify(generateArt('x', 16, 4).targets)),
     hashString(JSON.stringify(generateArt('x', 16, 4).targets)), 'generator deterministic');
  // Lessons are completable (sanity: all targets fillable).
  for (const l of LESSONS) {
    const { content } = lessonContent(l.id);
    const s = new Session(content);
    s.start();
    fillAll(s);
    eq(s.state.status, 'complete', `lesson ${l.id} completable`);
  }
}

// ---------------------------------------------------------------------------
section('golden sessions: easy / medium / hard / interrupted / terminal');
{
  // Easy: full region playthrough of a lesson board.
  const runGolden = (content, script) => {
    const s = new Session(content, { sessionId: 'golden' });
    s.start();
    script(s);
    return s;
  };
  const auto = (s, useRegion) => {
    let guard = 10000;
    while (!rules.isTerminal(s.state) && guard-- > 0) {
      const la = rules.legalActions(s.state);
      if (!la.colors.length) break;
      const pick = la.colors[0];
      const cell = pick.sample;
      s.select(pick.color);
      if (useRegion) s.fill(cell, pick.color, 'region');
      else s.fill(cell, pick.color, 'brush');
      s.advanceTime(500);
    }
  };
  const g1 = runGolden(lessonContent('learn-1').content, (s) => auto(s, false));
  eq(g1.state.status, 'complete', 'golden easy completes');
  const g2 = runGolden(practiceContent('standard', 'golden-std'), (s) => auto(s, true));
  eq(g2.state.status, 'complete', 'golden medium completes');
  ok(g2.state.stats.regionFills > 0, 'golden medium used region tool');
  const g3 = runGolden(challengeContent('speed', 2, 'golden-hard'), (s) => auto(s, true));
  ok(['complete', 'failed'].includes(g3.state.status), 'golden hard reaches terminal');
  // Interrupted: abandon mid-run.
  const g4 = runGolden(practiceContent('calm', 'golden-int'), (s) => {
    auto(s, true);
    if (!rules.isTerminal(s.state)) s.abandon();
  });
  // Resumed: snapshot → restore → continue → same terminal hash as uninterrupted.
  const contentR = practiceContent('calm', 'golden-resume');
  const sA = new Session(contentR, { sessionId: 'res' });
  sA.start();
  const sB = new Session(contentR, { sessionId: 'res' });
  sB.start();
  // play 10 fills on both
  for (let i = 0; i < 10; i++) {
    for (const s of [sA, sB]) {
      if (rules.isTerminal(s.state)) break;
      const la = rules.legalActions(s.state);
      const pick = la.colors[0];
      s.select(pick.color);
      s.fill(pick.sample, pick.color, 'brush');
      s.advanceTime(400);
    }
  }
  const snap = sB.snapshot();
  const sC = Session.restore(snap, {});
  eq(rules.hashState(sC.state), rules.hashState(sB.state), 'restore reproduces hash');
  // finish both
  for (const s of [sA, sC]) auto(s, true);
  eq(rules.hashState(sA.state), rules.hashState(sC.state), 'resumed session matches uninterrupted');

  // Golden totals (pinned — regenerate only with a deliberate rules change).
  console.log('   golden totals:', {
    easy: g1.state.final.total, medium: g2.state.final.total,
    hard: g3.state.final?.total ?? 'n/a', interrupted: g4.state.final.total,
  });
  eq(g1.state.final.total, 2298, 'golden easy total pinned');
  eq(g1.state.final.elapsedMs, 17500, 'golden easy time pinned');
}

// ---------------------------------------------------------------------------
section('session: boards, tie-breaks');
{
  const s = new Session(testContent());
  s.start();
  fillAll(s);
  const e = boardEntryFromSession(s, 'Tester');
  ok(e.envelope && e.score > 0, 'board entry carries envelope + score');
  const a = { score: 100, progressPct: 100, errors: 0, elapsedMs: 5000, sessionId: 'a' };
  const b = { score: 100, progressPct: 100, errors: 1, elapsedMs: 4000, sessionId: 'b' };
  ok(compareBoardEntries(a, b) < 0, 'tie → fewer errors wins');
  const c = { ...a, sessionId: 'z' };
  ok(compareBoardEntries(a, c) < 0, 'full tie → stable session id');
}

// ---------------------------------------------------------------------------
section('studio: shelves, seasons, album, time-lapse, second picture');
{
  const all = allShelfPictures();
  ok(all.length >= 17, 'the shelves hold every authored art and the new studies');
  eq(new Set(all.map((p) => p.id)).size, all.length, 'shelf picture ids are unique');
  for (const sh of SHELVES.filter((x) => x.id !== 'seasonal')) ok(all.some((p) => p.shelf === sh.id), `shelf ${sh.id} is not empty`);
  eq(shelfPictures('2026-12-05').seasonal.map((p) => p.art).join(), 'snow', 'December opens the snow crystal');
  eq(shelfPictures('2026-02-10').seasonal.map((p) => p.art).join(), 'heart', 'mid February opens the heart bloom');
  eq(shelfPictures('2026-10-20').seasonal.map((p) => p.art).join(), 'pumpkin', 'late October opens the pumpkin lantern');
  eq(shelfPictures('2026-06-15').seasonal.length, 0, 'the seasonal shelf is empty out of season');
  ok(inSeason(getArt('snow'), '2027-01-05') && !inSeason(getArt('snow'), '2027-01-07'), 'the snow season wraps the new year');
  for (const p of all) {
    const c = shelfContent(p.id);
    ok(c && c.meta.mode === 'shelf' && !c.meta.ranked, `${p.id} is an unranked shelf board`);
    ok(validateContent(c).length === 0, `${p.id} validates`);
    const same = shelfContent(p.id);
    eq(JSON.stringify(same), JSON.stringify(c), `${p.id} is deterministic`);
  }
  ok(STUDIO_ARTS.some((a) => a.shelf === 'objects' && a.rows.join('').match(/[bcd]/)), 'object studies are shaded in several tones');
  eq(pieceContent('daily-2026-12-06').meta.picture, dailyContent('2026-12-06').meta.picture, 'a daily keeps its picture name');
  ok(dailyContent('2026-12-06').meta.picture.length > 3, 'the daily has a named picture');

  // The second picture: its cells span two target colors, and the whole board is paintable.
  const mid = shelfContent('shelf-midnight');
  ok(mid.meta.secret.cells.length === 9, 'the midnight window hides a nine-cell star');
  ok(new Set(mid.meta.secret.cells.map((i) => mid.targets[i])).size >= 2, 'the hidden star spans two colors');

  // The album: a finished picture is kept with its film, which replays to the same result.
  const content = shelfContent('shelf-cube');
  const s = new Session(content);
  s.start();
  for (let i = 0; i < content.targets.length; i++) s.fill(i, content.targets[i], 'brush');
  s.advanceTime(1000);
  ok(s.status === 'complete', 'a shelf picture completes');
  const d = defaultData();
  const final = rules.scoreBreakdown(s.state);
  const film = filmFrom(s.log);
  ok(film && film.length === content.targets.length, 'the film keeps every painted command');
  recordRound(d, { state: s.state, mode: 'shelf', contentId: content.id, final, film, now: 5 });
  ok(d.album['shelf-cube'].score === final.total && d.album['shelf-cube'].film.length === film.length, 'the album keeps the score and film');
  recordRound(d, { state: s.state, mode: 'practice', contentId: 'practice-x', final, film, now: 6 });
  eq(Object.keys(d.album).length, 1, 'only studio pictures and dailies join the album');
  const back = normalizeData(JSON.parse(JSON.stringify(d)));
  eq(JSON.stringify(back.album), JSON.stringify(d.album), 'the album survives a save round trip');
  eq(Object.keys(normalizeData({ album: { evil: { score: 1 }, 'shelf-x': { score: 'a', film: 'no' } } }).album).join(), 'shelf-x', 'a stored album is cleaned');
  const r = new Session(content);
  r.start();
  for (const cmd of filmCommands(film)) r.dispatch(cmd);
  r.advanceTime(1000);
  eq(rules.hashState(r.state), rules.hashState(s.state), 'the time-lapse replays to the identical board');
  const merged = mergeData({ album: { 'shelf-cube': { score: 10, ms: 9000, at: 3 } } }, d);
  ok(merged.album['shelf-cube'].score === final.total && merged.album['shelf-cube'].film, 'merging keeps the better score and its film');
  const empty = defaultData();
  recordRound(empty, { state: s.state, mode: 'daily', contentId: 'daily-2026-12-06', final, film: null, now: 9 });
  ok(empty.album['daily-2026-12-06'] && !empty.album['daily-2026-12-06'].film, 'a daily is kept in the album');
}

// The save model (js/progress.js) is tested in tests/progress.test.mjs.


// ---------------------------------------------------------------------------
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log('Failures:', failures.join(' | '));
  process.exit(1);
}
console.log('ALL TESTS PASSED');
