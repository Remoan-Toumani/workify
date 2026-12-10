'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildSessions } = require('../src/core/sessions');
const S = require('../src/core/shared');
const { redact, deepMerge } = require('../src/core/util');

const MIN = 60000;
const T0 = new Date(2026, 11, 3, 10, 0).getTime(); // 10:00 local
const at = (minutes) => T0 + minutes * MIN;
const ev = (minutes, project = 'A', kind = 'prompt') => ({ time: at(minutes), project, kind });
const opts = { gapMinutes: 45, leadMinutes: 10, commitLeadMinutes: 30, tailMinutes: 10, minMinutes: 15, roundMinutes: 5 };

test('events close together form one session with lead and tail time', () => {
  const { sessions } = buildSessions([ev(0), ev(20), ev(60)], opts);
  assert.strictEqual(sessions.length, 1);
  assert.strictEqual(sessions[0].start, at(-10));
  assert.strictEqual(sessions[0].end, at(70));
});

test('a long pause splits sessions', () => {
  const { sessions } = buildSessions([ev(0), ev(100)], opts);
  assert.strictEqual(sessions.length, 2);
});

test('a session that starts with a commit gets more lead time', () => {
  const { sessions } = buildSessions([ev(0, 'A', 'commit')], opts);
  assert.strictEqual(sessions[0].start, at(-30));
});

test('short sessions are stretched to the minimum', () => {
  const { sessions } = buildSessions([ev(0)], { ...opts, leadMinutes: 0, tailMinutes: 0 });
  assert.strictEqual(sessions[0].end - sessions[0].start, 15 * MIN);
});

test('sessions of different projects do not overlap', () => {
  const { sessions } = buildSessions([ev(0, 'A'), ev(30, 'A'), ev(35, 'B'), ev(90, 'B')], opts);
  assert.strictEqual(sessions.length, 2);
  assert.ok(sessions[1].start >= sessions[0].end);
});

test('a session hidden inside another project is reported, not double counted', () => {
  const { sessions, warnings } = buildSessions([ev(0, 'A'), ev(40, 'A'), ev(80, 'A'), ev(30, 'B')], opts);
  assert.strictEqual(sessions.length, 1);
  assert.strictEqual(warnings.length, 1);
  assert.strictEqual(warnings[0].project, 'B');
});

test('sessions are clipped to the day window', () => {
  const window = { from: at(-5), to: at(30) };
  const { sessions } = buildSessions([ev(0), ev(25)], opts, window);
  assert.strictEqual(sessions[0].start, window.from);
  assert.strictEqual(sessions[0].end, window.to);
});

test('waiting fills up to the target right after the last block', () => {
  const window = S.dayWindow('2026-12-03', 5);
  const blocks = [{ start: at(0), end: at(120) }];
  const w = S.placeWaiting({ blocks, targetMs: 7.25 * S.HOUR, window, defaultStart: at(0) });
  assert.strictEqual(w.need, 5.25 * S.HOUR);
  assert.strictEqual(w.start, at(120));
  assert.strictEqual(w.end, at(120) + 5.25 * S.HOUR);
});

test('no waiting when the target is already reached', () => {
  const window = S.dayWindow('2026-12-03', 5);
  const w = S.placeWaiting({ blocks: [{ start: at(0), end: at(480) }], targetMs: 7.25 * S.HOUR, window, defaultStart: at(0) });
  assert.strictEqual(w.start, null);
});

test('waiting moves before the first block if it would run past the end of the day', () => {
  const window = S.dayWindow('2026-12-03', 5);
  const late = new Date(2026, 11, 4, 2, 0).getTime(); // 02:00, near the 05:00 day end
  const blocks = [{ start: late, end: late + S.HOUR }];
  const w = S.placeWaiting({ blocks, targetMs: 7 * S.HOUR, window, defaultStart: at(0) });
  assert.strictEqual(w.end, late);
  assert.strictEqual(w.start, late - 6 * S.HOUR);
});

test('times before the day start belong to the next calendar day', () => {
  const t = S.atTime('2026-12-03', '02:30', 5);
  assert.strictEqual(new Date(t).getDate(), 4);
  assert.strictEqual(S.logicalToday(5, new Date(2026, 11, 4, 3, 0)), '2026-12-03');
});

test('durations are read the way people type them', () => {
  const cases = { '1:30': 90, '0:45': 45, '1.5': 90, '1,5': 90, '2': 120, '90': 90, '90m': 90, '1h30': 90, '1h 30m': 90, '2h': 120 };
  for (const [input, minutes] of Object.entries(cases)) assert.strictEqual(S.parseDuration(input), minutes, input);
  for (const bad of ['', 'abc', '1:75', '0', '25:00']) assert.strictEqual(S.parseDuration(bad), null, bad);
  assert.strictEqual(S.fmtHM(90 * MIN), '1:30');
  assert.strictEqual(S.fmtHM(5 * MIN), '0:05');
});

test('secrets are redacted from prompts', () => {
  const out = redact('use key AIzaSyA1234567890abcdefghijklmnopq and password: hunter2');
  assert.ok(!out.includes('AIzaSy'));
  assert.ok(!out.includes('hunter2'));
});

test('Git Bash and Windows spellings of a path are the same folder', { skip: process.platform !== 'win32' }, () => {
  const { pathKey } = require('../src/core/util');
  assert.strictEqual(pathKey('/c/Projects/keyfinder-fe/'), pathKey('c:\\Projects\\keyfinder-fe'));
});

test('default tags are learned from recent entries', () => {
  const { inferDefaultTags } = require('../src/core/clockify');
  const catalog = {
    tags: [{ id: 'wt' }, { id: 'ot' }],
    recent: [
      { billable: true, description: 'Leads tab', taskId: 'x', tagIds: ['wt'] },
      { billable: true, description: 'Stats', taskId: 'x', tagIds: ['wt'] },
      { billable: true, description: 'Hotfix', taskId: 'x', tagIds: ['ot', 'wt'] },
      { billable: false, description: 'waiting for tasks', taskId: 'w', tagIds: ['gone'] },
    ],
  };
  assert.deepStrictEqual(inferDefaultTags(catalog, { taskId: 'w' }), { work: ['wt'], waiting: [] });
});

test('a subfolder of the same day counts for its outer folder unless it is mapped', { skip: process.platform !== 'win32' }, () => {
  const { mergeSubfolders } = require('../src/core/planner');
  const { pathKey } = require('../src/core/util');
  const events = [
    { project: 'C:\\Work\\app' },
    { project: 'C:\\Work\\app\\src\\renderer' },
    { project: 'C:\\Work\\app\\docs' },
    { project: 'C:\\Work\\other' },
  ];
  mergeSubfolders(events, new Set([pathKey('C:\\Work\\app\\docs')]));
  assert.deepStrictEqual(events.map((e) => e.project), ['C:\\Work\\app', 'C:\\Work\\app', 'C:\\Work\\app\\docs', 'C:\\Work\\other']);
});

test('an excluded folder also excludes every folder inside it', { skip: process.platform !== 'win32' }, () => {
  const { makeResolver } = require('../src/core/planner');
  const resolve = makeResolver([
    { path: 'C:\\NoSuchRoot\\personal', projectId: '', taskId: '', ignore: true },
    { path: 'C:\\NoSuchRoot\\work', projectId: 'p1', taskId: '', ignore: false },
  ]);
  assert.strictEqual(resolve('C:\\NoSuchRoot\\personal').mapping.ignore, true);
  assert.strictEqual(resolve('c:\\nosuchroot\\personal\\app\\src').mapping.ignore, true);
  assert.strictEqual(resolve('/c/NoSuchRoot/personal/other').mapping.ignore, true);
  assert.strictEqual(resolve('C:\\NoSuchRoot\\work\\api').mapping.ignore, false);
  assert.strictEqual(resolve('C:\\NoSuchRoot\\personal-2').mapping, null);
});

test('saved settings merge over defaults', () => {
  const merged = deepMerge({ a: { x: 1, y: 2 }, list: [1] }, { a: { y: 3 }, list: [] });
  assert.deepStrictEqual(merged, { a: { x: 1, y: 3 }, list: [] });
});
