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

// ---------- splitting a session into pieces of work ----------

const SPLIT = require('../src/core/split');
const T1 = new Date(2026, 11, 9, 14, 40).getTime(); // 14:40, the session start
const hm = (h, m) => new Date(2026, 11, 9, h, m).getTime();
const p = (h, m, text = 'prompt') => ({ time: hm(h, m), kind: 'prompt', text, source: 'claude' });
const c = (h, m, text) => ({ time: hm(h, m), kind: 'commit', text, hash: 'abc1234' });

// The prompts and commits of one afternoon, in time order (git stash commits removed).
const afternoon = [
  p(14, 53, 'add a total_related_leads column with a number filter and sort'),
  p(15, 6, 'checkout the branch of the epic'),
  p(15, 18, 'related leads tab: same actions as the leads table'),
  c(15, 35, 'feat(project-management): enhance project leads and related leads functionality'),
  p(15, 53, 'Data Mining: preserve applied filters in the URL'),
  p(16, 24, 'App Users table: keep filters when going back'),
  c(16, 40, 'refactor(social-scraping): streamline pagination and filtering logic across components'),
  p(16, 41, 'fix the conflict on test'),
  p(16, 56, 'zone 3d upload validation rules for apartment pictures'),
  c(17, 5, 'feat(zone-viewer): update apartment image validation and naming conventions'),
];

test('without AI, each commit closes a piece of work', () => {
  const groupOf = SPLIT.groupByCommits(afternoon);
  assert.deepStrictEqual(groupOf, [0, 0, 0, 0, 1, 1, 1, 2, 2, 2]);
  const blocks = SPLIT.layoutGroups({ items: afternoon, groupOf, start: T1, end: hm(17, 20) });
  assert.deepStrictEqual(blocks.map((b) => [S.hhmm(b.start), S.hhmm(b.end)]), [['14:40', '15:45'], ['15:45', '16:40'], ['16:40', '17:20']]);
});

test('commits about the same work stay one piece', () => {
  const items = [
    p(10, 0), c(10, 30, 'feat(leads): add related leads column'),
    p(11, 0), c(11, 30, 'fix(leads): sort of the related leads column'),
    p(12, 0), c(12, 30, 'Add apartment image validation rules'),
    p(13, 0), c(13, 30, 'apartment image validation: naming rules'),
  ];
  assert.deepStrictEqual(SPLIT.groupByCommits(items), [0, 0, 0, 0, 2, 2, 2, 2]);
  // Commits right after each other close the same piece.
  assert.deepStrictEqual(SPLIT.groupByCommits([p(10, 0), c(10, 30, 'one thing'), c(10, 34, 'another thing'), p(11, 0)]), [0, 0, 0, 1]);
});

test('pieces are laid out back to back, one block each, in the order the work began', () => {
  const items = [p(10, 0), p(10, 30), p(11, 0), p(11, 30)];
  const blocks = SPLIT.layoutGroups({ items, groupOf: [0, 1, 0, 1], start: hm(9, 50), end: hm(11, 40) });
  assert.deepStrictEqual(blocks.map((b) => [b.group, S.hhmm(b.start), S.hhmm(b.end), b.items]),
    [[0, '09:50', '10:45', [0, 2]], [1, '10:45', '11:40', [1, 3]]]);
});

test('a piece shorter than the minimum joins the work around it', () => {
  const items = [p(10, 0), p(10, 30), p(10, 31), p(10, 40)];
  const blocks = SPLIT.layoutGroups({ items, groupOf: [0, 0, 1, 0], start: hm(9, 50), end: hm(10, 50) });
  assert.strictEqual(blocks.length, 1);
  assert.deepStrictEqual([S.hhmm(blocks[0].start), S.hhmm(blocks[0].end)], ['09:50', '10:50']);
});

test('the description without AI drops the commit prefix and repeats nothing', () => {
  const { fallbackDescription } = require('../src/core/match');
  const evidence = { prompts: [], commits: [
    { text: 'feat(project-management): enhance project leads filtering and column options' },
    { text: 'feat(project-management): enhance project leads and related leads functionality' },
  ] };
  assert.strictEqual(fallbackDescription({ evidence }), 'Enhance project leads and related leads functionality');
});

test('the AI splits a session by topic, and its pieces cover the session', async () => {
  const { describeDrafts } = require('../src/core/ai');
  const toEv = SPLIT.toEvidence(afternoon, 4);
  const draft = { id: 'k|1', sessionId: 'k|1', kind: 'work', split: true, start: T1, end: hm(17, 20), projectId: 'p1', autoTask: true, taskId: '', folderName: 'fe', evidence: toEv };
  const answer = [{ session: 0, pieces: [
    { items: [0, 1, 2, 3], description: 'Related leads column with filter and sort', taskId: 't1' },
    // Item 7 (the merge conflict) is left out on purpose: it goes with its neighbours.
    { items: [4, 5, 6], description: 'Keep applied filters when going back', taskId: 'not-a-task' },
    { items: [8, 9], description: 'Apartment image validation rules', taskId: null },
  ] }];
  const realFetch = global.fetch;
  global.fetch = async () => ({ ok: true, text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }] }) });
  try {
    const catalog = { projects: [{ id: 'p1', name: 'KeyFinder', tasks: [{ id: 't1', name: 'Projects', status: 'ACTIVE' }, { id: 't2', name: 'Data Mining', status: 'ACTIVE' }] }], recent: [] };
    const settings = { ai: { enabled: true, apiKey: 'test', model: 'm' }, sessions: opts };
    const { results } = await describeDrafts({ drafts: [draft], catalog, settings });
    assert.strictEqual(results.length, 1);
    assert.deepStrictEqual(results[0].ids, ['k|1']);
    const parts = results[0].parts;
    assert.deepStrictEqual(parts.map((x) => x.id), ['k|1#0', 'k|1#1', 'k|1#2']);
    assert.deepStrictEqual(parts.map((x) => [S.hhmm(x.start), S.hhmm(x.end)]), [['14:40', '15:45'], ['15:45', '16:50'], ['16:50', '17:20']]);
    assert.strictEqual(parts[0].taskId, 't1');
    assert.strictEqual(parts[1].taskId, 't2', 'an unknown task id falls back to the task the words match');
    assert.strictEqual(parts[1].evidence.prompts.length, 3, 'the left-out prompt joins the piece next to it');
    assert.strictEqual(parts[0].evidence.activity, 4);
  } finally {
    global.fetch = realFetch;
  }
});

test('fixing overlaps moves entries later and keeps every duration', () => {
  // The day in the screenshot: the first entry was stretched to 2:00 by hand.
  const blocks = [
    { start: hm(14, 40), end: hm(16, 40) },
    { start: hm(15, 45), end: hm(16, 45) },
    { start: hm(16, 50), end: hm(18, 0) },
    { start: hm(18, 0), end: hm(21, 0) }, // waiting, edited by hand
  ];
  const out = S.removeOverlaps({ blocks });
  assert.deepStrictEqual(out.map((b) => `${S.hhmm(b.start)}-${S.hhmm(b.end)}`), ['14:40-16:40', '16:40-17:40', '17:40-18:50', '18:50-21:50']);
  // Entries already in Clockify do not move; a draft goes after them.
  const fixed = [{ start: hm(10, 0), end: hm(11, 0) }];
  const moved = S.removeOverlaps({ blocks: [{ start: hm(10, 30), end: hm(11, 0) }], fixed });
  assert.deepStrictEqual([S.hhmm(moved[0].start), S.hhmm(moved[0].end)], ['11:00', '11:30']);
});

test('merging entries asks the AI for one description from their descriptions and commits', async () => {
  const { describeMerge } = require('../src/core/ai');
  const ev = (items) => SPLIT.toEvidence(items);
  const entries = [
    { start: hm(13, 55), end: hm(14, 25), description: 'Treat apartment IDs differing only in case as duplicates',
      evidence: ev([p(14, 0, 'ids in other case count as duplicates'), c(14, 20, 'fix(zone-viewer): case-insensitive apartment ids')]) },
    { start: hm(14, 25), end: hm(15, 0), description: 'Update apartment feature value validation rules',
      evidence: ev([p(14, 30, 'validation of feature values'), c(14, 55, 'fix(zone-viewer): case-insensitive apartment ids')]) },
  ];
  const catalog = { projects: [{ id: 'p1', name: 'KeyFinder', tasks: [{ id: 't1', name: 'Projects', status: 'ACTIVE' }, { id: 't2', name: 'Web content', status: 'ACTIVE' }] }], recent: [] };
  const settings = { ai: { enabled: true, apiKey: 'test', model: 'm' } };
  const realFetch = global.fetch;
  let sent = '';
  const reply = (answer) => async (_url, req) => {
    sent = JSON.parse(req.body).contents[0].parts[0].text;
    return { ok: true, text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }] }) };
  };
  try {
    global.fetch = reply({ description: 'Apartment validation: case-insensitive IDs and feature values', taskId: 't1' });
    const r = await describeMerge({ entries, projectId: 'p1', pickTask: true, catalog, settings });
    assert.deepStrictEqual(r, { model: 'm', description: 'Apartment validation: case-insensitive IDs and feature values', taskId: 't1' });
    const input = JSON.parse(sent.slice(sent.indexOf('Merged entries:') + 'Merged entries:'.length));
    assert.deepStrictEqual(input.entries.map((e) => e.description), entries.map((e) => e.description));
    assert.strictEqual(input.commits.length, 1, 'the same commit is sent once');
    assert.strictEqual(input.prompts, undefined, 'prompts are left out when there are commits');
    assert.deepStrictEqual(input.tasks.map((t) => t.id), ['t1', 't2']);

    // A task the project does not have is dropped; without pickTask no tasks are offered.
    global.fetch = reply({ description: 'Apartment validation', taskId: 'nope' });
    assert.strictEqual((await describeMerge({ entries, projectId: 'p1', pickTask: true, catalog, settings })).taskId, null);
    await describeMerge({ entries, projectId: 'p1', pickTask: false, catalog, settings });
    assert.ok(!sent.includes('"tasks"'));

    // Without commits, the prompts are sent instead.
    const noCommits = entries.map((e) => ({ ...e, evidence: { ...e.evidence, commits: [] } }));
    await describeMerge({ entries: noCommits, projectId: 'p1', pickTask: false, catalog, settings });
    assert.strictEqual(JSON.parse(sent.slice(sent.indexOf('Merged entries:') + 15)).prompts.length, 2);

    global.fetch = reply({ description: '' });
    await assert.rejects(describeMerge({ entries, projectId: 'p1', pickTask: false, catalog, settings }), /did not return a description/);
  } finally {
    global.fetch = realFetch;
  }
});

// ---------- picking the task ----------

test('changed files become the folders they are in, most changed first', () => {
  const { areasOf } = require('../src/core/util');
  assert.deepStrictEqual(areasOf(['src/web-content/a.ts', 'package.json', 'src/projects/zone/b.ts', 'src/web-content/c.ts', 'src\\projects\\zone\\d.ts', 'src/web-content/e.ts']),
    ['src/web-content', 'src/projects/zone']);
  assert.deepStrictEqual(areasOf([]), []);
});

test('each commit carries the folders it changed', async () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { execFileSync } = require('child_process');
  const { collectGit } = require('../src/core/collectors/git');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workify-git-'));
  const run = (...args) => execFileSync('git', args, { cwd: dir, windowsHide: true, stdio: 'pipe' });
  try {
    run('init', '-q');
    run('config', 'user.email', 'dev@example.com');
    run('config', 'user.name', 'Dev');
    fs.mkdirSync(path.join(dir, 'src', 'web-content'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src', 'projects'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'web-content', 'banner.ts'), 'a');
    fs.writeFileSync(path.join(dir, 'README.md'), 'a');
    run('add', '.');
    run('commit', '-q', '-m', 'feat(web-content): banner');
    fs.writeFileSync(path.join(dir, 'src', 'projects', 'leads.ts'), 'b');
    run('add', '.');
    run('commit', '-q', '-m', 'feat(projects): leads column');
    const now = Date.now();
    const { events, warnings } = await collectGit({ repos: [dir], from: now - 3600e3, to: now + 60e3 });
    assert.deepStrictEqual(warnings, []);
    const byText = Object.fromEntries(events.map((e) => [e.text, e.areas]));
    assert.deepStrictEqual(byText, { 'feat(web-content): banner': ['src/web-content'], 'feat(projects): leads column': ['src/projects'] });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a prompt carries the files Claude Code edited answering it', async () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { collectClaude } = require('../src/core/collectors/claude');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workify-claude-'));
  const cwd = path.join(root, 'repo');
  const at = (s) => new Date(Date.now() - 600e3 + s * 1000).toISOString();
  const line = (o) => JSON.stringify(o);
  const edit = (s, file) => line({ type: 'assistant', timestamp: at(s), cwd, message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: file } }] } });
  try {
    fs.mkdirSync(path.join(root, 'proj'));
    fs.writeFileSync(path.join(root, 'proj', 's.jsonl'), [
      line({ type: 'user', timestamp: at(0), cwd, gitBranch: 'feature/web-banner', message: { role: 'user', content: 'move the banner' } }),
      edit(5, path.join(cwd, 'src', 'web-content', 'banner.ts')),
      edit(6, path.join(os.tmpdir(), 'outside.txt')),
      line({ type: 'user', timestamp: at(9), cwd, message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } }),
      edit(10, path.join(cwd, 'src', 'web-content', 'styles.css')),
      line({ type: 'user', timestamp: at(20), cwd, message: { role: 'user', content: 'now the leads column' } }),
      edit(25, path.join(cwd, 'src', 'projects', 'leads.ts')),
    ].join('\n'));
    const out = await collectClaude({ from: Date.now() - 3600e3, to: Date.now() + 60e3, root });
    const prompts = out.filter((e) => e.kind === 'prompt');
    assert.deepStrictEqual(prompts.map((p) => [p.text, p.branch, p.files]), [
      ['move the banner', 'feature/web-banner', ['src/web-content/banner.ts', 'src/web-content/styles.css']],
      ['now the leads column', '', ['src/projects/leads.ts']],
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the AI gets what each task covers, the folders and the branch', async () => {
  const { describeDrafts } = require('../src/core/ai');
  const evidence = {
    prompts: [{ time: hm(10, 0), source: 'claude', text: 'move the banner', areas: ['src/web-content'], branch: 'feature/web-banner' }],
    commits: [{ time: hm(10, 30), hash: 'abc1234', text: 'feat: banner', areas: ['src/web-content'] }],
    activity: 0,
  };
  const draft = { id: 'k|2', sessionId: 'k|2', kind: 'work', split: false, start: hm(9, 50), end: hm(10, 40), projectId: 'p1', autoTask: true, taskId: '', folderName: 'fe', evidence };
  const catalog = {
    projects: [{ id: 'p1', name: 'KeyFinder', tasks: [{ id: 't1', name: 'Projects', status: 'ACTIVE' }, { id: 't2', name: 'Web content', status: 'ACTIVE' }] }],
    recent: [
      { projectId: 'p1', taskId: 't2', description: 'Home page banner slider', billable: true },
      { projectId: 'p1', taskId: 't2', description: 'Home page banner slider', billable: true },
      { projectId: 'p1', taskId: 't1', description: 'Related leads column', billable: true },
    ],
  };
  const realFetch = global.fetch;
  let sent = '';
  global.fetch = async (_url, req) => {
    sent = JSON.parse(req.body).contents[0].parts[0].text;
    const answer = [{ session: 0, pieces: [{ items: [0, 1], description: 'Move the home banner', taskId: 't2' }] }];
    return { ok: true, text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }] }) };
  };
  try {
    const { results } = await describeDrafts({ drafts: [draft], catalog, settings: { ai: { enabled: true, apiKey: 'test', model: 'm' }, sessions: opts } });
    assert.strictEqual(results[0].parts[0].taskId, 't2');
    const session = JSON.parse(sent.slice(sent.indexOf('Sessions:') + 'Sessions:'.length))[0];
    assert.deepStrictEqual(session.tasks, [
      { id: 't1', name: 'Projects', examples: ['Related leads column'] },
      { id: 't2', name: 'Web content', examples: ['Home page banner slider'] },
    ]);
    assert.deepStrictEqual(session.branches, ['feature/web-banner']);
    assert.deepStrictEqual(session.items.map((x) => x.areas), [['src/web-content'], ['src/web-content']]);
  } finally {
    global.fetch = realFetch;
  }
});

test('without AI, the folders the work changed help pick the task', () => {
  const { guessTask } = require('../src/core/match');
  const project = { id: 'p1', tasks: [{ id: 't1', name: 'Projects', status: 'ACTIVE' }, { id: 't2', name: 'Web content', status: 'ACTIVE' }] };
  const draft = (areas) => ({ evidence: { prompts: [{ text: 'move it a bit to the left', areas }], commits: [] } });
  assert.strictEqual(guessTask(draft(['src/app/web-content/banner']), project), 't2');
  assert.strictEqual(guessTask(draft(['src/app/projects/leads']), project), 't1');
});
