'use strict';
const path = require('path');
const { collectClaude } = require('./collectors/claude');
const { collectCursor } = require('./collectors/cursor');
const { collectGit, gitTop } = require('./collectors/git');
const { buildSessions } = require('./sessions');
const { suggestProject, guessTask, fallbackDescription } = require('./match');
const { groupByCommits, layoutGroups, evidenceItems, toEvidence } = require('./split');
const { iso } = require('./clockify');
const S = require('./shared');
const { normPath, pathKey, isUnder, redact, oneLine, areasOf } = require('./util');

// Maps a working directory to its project folder: the deepest configured mapping that
// contains it, otherwise the git repository root, otherwise the directory itself.
function makeResolver(mappings) {
  const ms = mappings
    .filter((m) => m.path)
    .map((m) => ({ ...m, key: pathKey(m.path) }))
    .sort((a, b) => b.key.length - a.key.length);
  const find = (k) => ms.find((m) => k === m.key || k.startsWith(m.key + path.sep));
  const cache = new Map();
  return (cwd) => {
    const k = pathKey(cwd);
    if (cache.has(k)) return cache.get(k);
    let r;
    const m = find(k);
    if (m) r = { path: normPath(m.path), mapping: m };
    else {
      const top = gitTop(cwd);
      r = { path: top || normPath(cwd), mapping: top ? find(pathKey(top)) || null : null };
    }
    cache.set(k, r);
    return r;
  };
}

// A folder inside another project folder of the same day (a terminal opened in src/ of a
// folder that is not a git repo) counts for the outer folder, unless it has its own mapping.
function mergeSubfolders(events, mappedKeys) {
  const roots = [...new Set(events.map((e) => e.project))].sort((a, b) => a.length - b.length);
  const parentOf = new Map();
  for (const p of roots) {
    if (mappedKeys.has(pathKey(p))) continue;
    const outer = roots.find((r) => r !== p && isUnder(p, r));
    if (outer) parentOf.set(p, parentOf.get(outer) || outer);
  }
  for (const e of events) if (parentOf.has(e.project)) e.project = parentOf.get(e.project);
  return events;
}

async function collectEvents({ window, settings, warnings }) {
  const events = [];
  const counts = { claude: 0, cursor: 0, git: 0 };
  const sources = [
    ['claude', collectClaude],
    ['cursor', collectCursor],
  ];
  for (const [name, collect] of sources) {
    if (!settings.sources[name]) continue;
    try {
      const evs = await collect(window);
      counts[name] = evs.filter((e) => e.kind === 'prompt').length;
      events.push(...evs);
    } catch (err) {
      warnings.push(`Could not read ${name} history: ${err.message}`);
    }
  }

  if (settings.sources.git) {
    const repos = new Map();
    const addRepo = (dir) => {
      const top = gitTop(dir);
      if (top) repos.set(pathKey(top), top);
    };
    for (const m of settings.mappings) if (m.path && !m.ignore) addRepo(m.path);
    for (const e of events) addRepo(e.cwd);
    const g = await collectGit({ repos: [...repos.values()], from: window.from, to: window.to, authors: settings.authorEmails });
    counts.git = g.events.length;
    events.push(...g.events);
    warnings.push(...g.warnings);
  }
  return { events, counts };
}

// Optional evidence fields (the folders a commit or a prompt's edits touched, the branch)
// are left off when empty, to keep drafts small.
function withExtras(item, extras) {
  for (const [k, v] of Object.entries(extras)) if (v && v.length) item[k] = v;
  return item;
}

function toDraft(session, resolve, catalog, projectsById, tagIds) {
  const { mapping } = resolve(session.project);
  const prompts = session.events.filter((e) => e.kind === 'prompt');
  const commits = session.events.filter((e) => e.kind === 'commit');
  const id = `${pathKey(session.project)}|${session.start}`;
  const draft = {
    id,
    sessionId: id, // shared by the entries one session is split into
    kind: 'work',
    projectPath: session.project,
    folderName: path.basename(session.project),
    start: session.start,
    end: session.end,
    projectId: (mapping && mapping.projectId) || '',
    taskId: (mapping && mapping.taskId) || '',
    autoTask: !(mapping && mapping.taskId),
    billable: true, // set from the project below, as Clockify does
    tagIds: [...tagIds],
    mapped: !!(mapping && mapping.projectId),
    suggested: false,
    description: '',
    selected: true,
    note: '',
    evidence: {
      prompts: prompts.map((e) => withExtras({ time: e.time, source: e.source, text: oneLine(redact(e.text), 300) }, { areas: areasOf(e.files, 4), branch: e.branch })),
      commits: commits.map((e) => withExtras({ time: e.time, hash: e.hash, text: oneLine(redact(e.text), 200) }, { areas: e.areas })),
      activity: session.events.length - prompts.length - commits.length,
    },
  };
  if (!draft.projectId) {
    const s = suggestProject(session.project, catalog);
    if (s) {
      draft.projectId = s.projectId;
      draft.suggested = true;
    } else {
      // A folder we know nothing about may be a personal project: leave it unticked.
      draft.selected = false;
      draft.note = 'New folder: choose a project, or exclude this folder';
    }
  }
  draft.description = fallbackDescription(draft);
  const project = projectsById.get(draft.projectId);
  if (project) draft.billable = !!project.billable;
  if (draft.autoTask && project) draft.taskId = guessTask(draft, project, catalog.recent);
  return draft;
}

// Splits a session's draft at its commits (see split.js), one entry per piece of work.
// The AI can regroup these later by topic; this is what is left when it cannot.
function splitDraft(draft, o, project, catalog) {
  const items = evidenceItems(draft.evidence);
  const blocks = layoutGroups({
    items, groupOf: groupByCommits(items), start: draft.start, end: draft.end,
    minMs: o.minMinutes * S.MIN, stepMs: o.roundMinutes * S.MIN,
  });
  if (blocks.length < 2) return [draft];
  return blocks.map((b, k) => {
    const part = {
      ...draft,
      id: `${draft.sessionId}#${k}`,
      start: b.start,
      end: b.end,
      tagIds: [...draft.tagIds],
      evidence: toEvidence(b.items.map((i) => items[i]), k === 0 ? draft.evidence.activity : 0),
    };
    part.description = fallbackDescription(part);
    if (part.autoTask && project) part.taskId = guessTask(part, project, catalog.recent);
    return part;
  });
}

/**
 * Builds the draft time entries for one logical day: work sessions found in
 * Claude Code, Cursor and git, plus "waiting for tasks" to reach the daily target.
 */
async function planDay({ date, settings, catalog, clockify, ledger = {} }) {
  const window = S.dayWindow(date, settings.day.startHour);
  const warnings = [];
  const { events, counts } = await collectEvents({ window, settings, warnings });

  const resolve = makeResolver(settings.mappings);
  const kept = [];
  for (const e of events) {
    const r = resolve(e.cwd);
    if (r.mapping && r.mapping.ignore) continue;
    e.project = r.path;
    kept.push(e);
  }
  mergeSubfolders(kept, new Set(settings.mappings.filter((m) => m.path).map((m) => pathKey(m.path))));

  const { sessions, warnings: overlaps } = buildSessions(kept, settings.sessions, window);
  for (const w of overlaps) {
    warnings.push(`${path.basename(w.project)} ${S.hhmm(w.start)}–${S.hhmm(w.end)} ran at the same time as ${path.basename(w.overlappedWith)} and was not counted separately.`);
  }

  const projectsById = new Map(catalog.projects.map((p) => [p.id, p]));
  const knownTags = new Set(catalog.tags.map((t) => t.id));
  const defaultTags = (ids) => (ids || []).filter((id) => knownTags.has(id));
  const drafts = sessions.flatMap((s) => {
    const d = toDraft(s, resolve, catalog, projectsById, defaultTags(settings.tags.work));
    return splitDraft(d, settings.sessions, projectsById.get(d.projectId), catalog);
  });

  const existing = (await clockify.timeEntries(catalog.workspaceId, catalog.user.id, window.from, window.to)).map((e) => {
    const p = projectsById.get(e.projectId);
    const t = p && p.tasks.find((x) => x.id === e.taskId);
    return {
      id: e.id,
      start: Date.parse(e.timeInterval.start),
      end: e.timeInterval.end ? Date.parse(e.timeInterval.end) : Date.now(),
      running: !e.timeInterval.end,
      projectName: p ? p.name : '',
      taskName: t ? t.name : '',
      description: e.description || '',
      billable: e.billable,
      tagIds: e.tagIds || [],
    };
  });

  for (const d of drafts) {
    if (ledger[d.id]) {
      d.selected = false;
      d.inClockify = true;
      d.note = 'Already sent to Clockify';
      continue;
    }
    const covered = existing.reduce((sum, e) => sum + S.overlap(d, e), 0);
    if (covered >= (d.end - d.start) / 2) {
      d.selected = false;
      d.inClockify = true;
      d.note = 'Overlaps an entry already in Clockify';
    }
  }

  const w = settings.waiting;
  const target = settings.day.targetHours * S.HOUR;
  const blocks = [...drafts.filter((d) => d.selected), ...existing];
  const defaultStart = S.atTime(date, settings.day.workStart, settings.day.startHour);
  const place = S.placeWaiting({ blocks, targetMs: target, window, defaultStart });
  drafts.push({
    id: `waiting|${date}`,
    kind: 'waiting',
    projectId: w.projectId,
    taskId: w.taskId,
    autoTask: false,
    billable: !!(projectsById.get(w.projectId) || {}).billable,
    tagIds: defaultTags(settings.tags.waiting),
    description: w.description,
    start: place.start || defaultStart,
    end: place.end || defaultStart,
    selected: !!place.start && !ledger[`waiting|${date}`],
    note: ledger[`waiting|${date}`] ? 'Already sent to Clockify' : '',
    evidence: null,
  });

  return { date, window, defaultStart, targetHours: settings.day.targetHours, drafts, existing, warnings, counts };
}

// The Clockify request body for one entry ({ start, end, projectId, taskId, description, billable, tagIds }).
function entryBody(d) {
  if (!d.projectId) throw new Error('No project selected');
  if (!(d.end > d.start)) throw new Error('End time must be after start time');
  const body = { start: iso(d.start), end: iso(d.end), billable: !!d.billable, description: d.description || '', projectId: d.projectId };
  if (d.taskId) body.taskId = d.taskId;
  if (d.tagIds && d.tagIds.length) body.tagIds = d.tagIds;
  return body;
}

async function pushDrafts({ drafts, clockify, workspaceId }) {
  const results = [];
  for (const d of drafts) {
    try {
      const created = await clockify.createTimeEntry(workspaceId, entryBody(d));
      results.push({ id: d.id, ok: true, clockifyId: created.id });
    } catch (err) {
      results.push({ id: d.id, ok: false, error: err.message });
    }
  }
  return results;
}

module.exports = { planDay, pushDrafts, entryBody, makeResolver, mergeSubfolders, splitDraft };
