'use strict';
const path = require('path');
const { tokens, oneLine } = require('./util');
const { similarCommits, stripPrefix } = require('./split');

// Suggests a Clockify project for a folder by name, preferring projects you log to often.
function suggestProject(folder, catalog) {
  const ft = tokens(path.basename(folder));
  if (!ft.length || !catalog) return null;
  const usage = new Map();
  for (const e of catalog.recent) usage.set(e.projectId, (usage.get(e.projectId) || 0) + 1);
  let best = null;
  for (const p of catalog.projects) {
    const pt = tokens(p.name);
    const hits = ft.filter((t) => pt.some((x) => x === t || x.startsWith(t) || t.startsWith(x))).length;
    if (!hits) continue;
    const score = hits * 10 + Math.min(usage.get(p.id) || 0, 9) + (p.tasks.length ? 0.5 : 0);
    if (!best || score > best.score) best = { projectId: p.id, projectName: p.name, score };
  }
  return best;
}

// Prompt and commit text without URLs and paths, which match task names by accident.
function evidenceText(draft) {
  return [...draft.evidence.prompts.map((p) => p.text), ...draft.evidence.commits.map((c) => c.text)]
    .join(' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\S*[\\/]\S*/g, ' ');
}

// Words that say nothing about the task. Unlike project matching, "projects" or "web" may
// well be a task's name here.
const TASK_STOP = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'add', 'new', 'fix', 'update',
  'src', 'app', 'lib', 'components', 'component', 'utils', 'hooks', 'pages', 'test', 'tests', 'index', 'common', 'shared',
]);

// The folders the work changed, as words: "src/app/web-content" gives "web content".
const areaText = (draft) => [...draft.evidence.prompts, ...draft.evidence.commits].flatMap((x) => x.areas || []).join(' ');

// Picks the active task whose name best matches the session's prompts, commits and the folders they changed.
// With no match, it takes the task you logged most recently in that project, then "General".
function guessTask(draft, project, recent = []) {
  if (!project) return '';
  const active = project.tasks.filter((t) => t.status !== 'DONE');
  if (!active.length) return '';
  const words = new Set(tokens(`${evidenceText(draft)} ${areaText(draft)}`, TASK_STOP).flatMap((w) => [w, w.replace(/s$/, '')]));
  let best = null;
  for (const t of active) {
    const hits = tokens(t.name, TASK_STOP).filter((x) => words.has(x) || words.has(x.replace(/s$/, ''))).length;
    if (hits && (!best || hits > best.hits)) best = { id: t.id, hits };
  }
  if (best) return best.id;
  const last = recent.find((e) => e.projectId === project.id && active.some((t) => t.id === e.taskId));
  if (last) return last.taskId;
  const general = active.find((t) => /^general$/i.test(t.name));
  return general ? general.id : '';
}

// Description without AI: commit subjects without their "feat(scope):" prefix, else the
// first prompt. Of commits about the same work, only the latest is kept.
function fallbackDescription(draft) {
  const subjects = [];
  for (const c of draft.evidence.commits) {
    const s = stripPrefix(c.text);
    const entry = { raw: c.text, text: s.charAt(0).toUpperCase() + s.slice(1) };
    const k = subjects.findIndex((x) => similarCommits(x.raw, c.text));
    if (k === -1) subjects.push(entry);
    else subjects[k] = entry;
  }
  if (subjects.length) return oneLine(subjects.map((x) => x.text).join('; '), 160);
  const first = draft.evidence.prompts[0];
  if (first) return oneLine(first.text.split('\n')[0], 120);
  return 'Development work';
}

module.exports = { suggestProject, guessTask, fallbackDescription };
