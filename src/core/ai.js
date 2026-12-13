'use strict';
const { oneLine } = require('./util');
const { layoutGroups, evidenceItems, toEvidence } = require('./split');
const { guessTask } = require('./match');
const S = require('./shared');

const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/models';

async function gemini({ apiKey, model, prompt }) {
  const res = await fetch(`${GEMINI}/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0.2 },
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    let msg = text;
    try { msg = JSON.parse(text).error.message; } catch { /* keep raw text */ }
    const err = new Error(`Gemini ${res.status} (${model}): ${String(msg).slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  const data = JSON.parse(text);
  const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
  const out = parts.map((p) => p.text || '').join('').replace(/^```(?:json)?\s*|\s*```$/g, '');
  return JSON.parse(out);
}

const RETRYABLE = new Set([429, 500, 503, 504]);

// Tries each model twice; moves on to the next one when a model is busy, rate limited
// or unknown. A bad key or a bad request (400, 401, 403) stops right away.
async function generate({ apiKey, models, prompt }) {
  let lastErr = null;
  for (const model of models) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        return { model, answer: await gemini({ apiKey, model, prompt }) };
      } catch (err) {
        lastErr = err;
        if (err.status === 404) break;
        if (err.status && !RETRYABLE.has(err.status)) throw err;
        if (attempt < 2) await new Promise((r) => setTimeout(r, 1500));
      }
    }
  }
  throw lastErr;
}

// Recent descriptions the user wrote, so the AI matches their style.
function styleExamples(catalog) {
  const seen = new Set();
  for (const e of catalog.recent) {
    if (e.billable && e.description && !/waiting/i.test(e.description)) seen.add(oneLine(e.description, 120));
  }
  return [...seen].slice(0, 15);
}

const MAX_PIECES = 5;
const MAX_ITEMS = 80;

const activeTasks = (p) => p.tasks.filter((t) => t.status !== 'DONE');

// The project's open tasks, each with up to 5 descriptions you logged on it before, so the
// AI learns what each task covers in your team.
function taskChoices(project, catalog) {
  return activeTasks(project).map((t) => {
    const seen = new Set();
    for (const e of catalog.recent) {
      if (seen.size < 5 && e.projectId === project.id && e.taskId === t.id && e.description) seen.add(oneLine(e.description, 100));
    }
    return seen.size ? { id: t.id, name: t.name, examples: [...seen] } : { id: t.id, name: t.name };
  });
}

// How to pick the task; both requests use it.
const TASK_RULES = [
  'Picking the task:',
  '- Tasks usually name an area or module of the product. Pick the one the work was about.',
  '- Look at the folders the work changed ("areas"), the commit scopes and words, the prompts, and the branch names.',
  '- "examples" are descriptions the developer logged on that task before. Work like them belongs to that task.',
  '- Answer null only when no task fits at all.',
];

// Branch names of the prompts, without the usual long-lived branches that say nothing.
const PLAIN_BRANCHES = /^(main|master|dev|develop|development|staging|test|HEAD)$/i;
function branchesOf(items) {
  const list = [...new Set(items.map((x) => x.branch).filter((b) => b && !PLAIN_BRANCHES.test(b)))].slice(0, 5);
  return list.length ? list : undefined;
}

// The folders changed most often across items, for a request that sends no item one by one.
function topAreas(items, max = 10) {
  const count = new Map();
  for (const x of items) for (const a of x.areas || []) count.set(a, (count.get(a) || 0) + 1);
  const list = [...count].sort((a, b) => b[1] - a[1]).slice(0, max).map(([a]) => a);
  return list.length ? list : undefined;
}

function checkReady(settings) {
  if (!settings.ai.enabled) throw new Error('AI descriptions are turned off in Settings.');
  if (!settings.ai.apiKey) throw new Error('Add a Gemini API key in Settings to write descriptions with AI.');
}

const modelsOf = (settings) => [...new Set([settings.ai.model, settings.ai.fallbackModel].filter(Boolean))];

// What the AI is asked about: a whole session it may split again (the drafts the session
// was split into without AI), or a single entry it only describes.
function unitsOf(drafts) {
  const units = [];
  const bySession = new Map();
  for (const d of drafts) {
    if (d.split && d.sessionId) {
      if (!bySession.has(d.sessionId)) {
        const u = { drafts: [], split: true };
        bySession.set(d.sessionId, u);
        units.push(u);
      }
      bySession.get(d.sessionId).drafts.push(d);
    } else units.push({ drafts: [d], split: false });
  }
  for (const u of units) {
    u.drafts.sort((a, b) => a.start - b.start);
    u.first = u.drafts[0];
    u.start = u.first.start;
    u.end = Math.max(...u.drafts.map((d) => d.end));
    u.activity = u.drafts.reduce((s, d) => s + (d.evidence.activity || 0), 0);
    u.items = evidenceItems({
      prompts: u.drafts.flatMap((d) => d.evidence.prompts),
      commits: u.drafts.flatMap((d) => d.evidence.commits),
    });
  }
  return units;
}

// The piece each item belongs to. Items the AI left out (or sent twice) go with the
// nearest item it did place.
function assignItems(items, pieces) {
  const groupOf = items.map(() => -1);
  pieces.forEach((p, g) => {
    for (const id of Array.isArray(p.items) ? p.items : []) {
      const i = Number(id);
      if (Number.isInteger(i) && i >= 0 && i < items.length && groupOf[i] === -1) groupOf[i] = g;
    }
  });
  if (groupOf.every((g) => g === -1)) return items.map(() => 0);
  return groupOf.map((g, i) => {
    if (g !== -1) return g;
    for (let k = 1; ; k++) {
      if (i - k >= 0 && groupOf[i - k] !== -1) return groupOf[i - k];
      if (i + k < items.length && groupOf[i + k] !== -1) return groupOf[i + k];
    }
  });
}

/**
 * Splits each session into its pieces of work and writes a description (and, where a
 * folder mapping does not fix it, a task) for each piece. Only redacted prompt text and
 * commit subjects are sent. Each result replaces the drafts in `ids` with `parts`.
 */
async function describeDrafts({ drafts, catalog, settings }) {
  checkReady(settings);
  const projects = new Map(catalog.projects.map((p) => [p.id, p]));
  const units = unitsOf(drafts.filter((d) => d.kind === 'work' && d.evidence));
  if (!units.length) return { model: settings.ai.model, results: [] };

  const input = units.map((u, i) => {
    const p = projects.get(u.first.projectId);
    return {
      session: i,
      project: p ? p.name : u.first.folderName,
      from: S.hhmm(u.start),
      to: S.hhmm(u.end),
      maxPieces: u.split ? MAX_PIECES : 1,
      branches: branchesOf(u.items),
      tasks: u.first.autoTask && p ? taskChoices(p, catalog) : undefined,
      items: u.items.slice(0, MAX_ITEMS).map((it, k) => ({
        id: k, at: S.hhmm(it.time), type: it.kind, text: it.text.slice(0, 220), areas: it.areas ? it.areas.slice(0, 4) : undefined,
      })),
    };
  });

  const examples = styleExamples(catalog);
  const prompt = [
    'You fill in Clockify time entries for a software developer.',
    'Each work session below lists, in time order, the prompts the developer sent to AI coding tools and the git commits they made.',
    'An item\'s "areas" are the folders it changed: for a commit, the files it committed; for a prompt, the files the AI tool edited in reply.',
    'Split each session into the separate pieces of work it contains. Each piece becomes one time entry.',
    '',
    'How to split:',
    '- A piece is one feature, fix or area of the product. Split only when the work is clearly about different things.',
    '- Commits are the strongest signal. Commits about the same work (the same scope, or the same feature in other words) belong to ONE piece. Never make two pieces for the same work.',
    '- A commit usually closes the work of the prompts just before it.',
    '- Housekeeping is not a piece of its own: git branches, stash, merge conflicts, pushing, "summarize what you did", short follow-up questions. Put it with the work it serves.',
    '- Every item belongs to exactly one piece. Use at most "maxPieces" pieces; use 1 when the whole session is one piece of work.',
    '',
    'For each piece write a short description in English (4 to 14 words) of the work that was done.',
    'Prompts may be in Arabic; always answer in English. Describe the feature or fix, not the conversation.',
    'No file paths, no secrets, no quotes, no trailing period.',
    'If a session has a "tasks" list, pick the taskId of each piece.',
    '',
    ...TASK_RULES,
    '',
    'Reply with JSON only: [{"session": number, "pieces": [{"items": [item ids], "description": string, "taskId": string | null}]}]',
    examples.length ? '\nThe developer writes descriptions like these:\n' + examples.map((e) => `- ${e}`).join('\n') : '',
    '\nSessions:\n' + JSON.stringify(input),
  ].join('\n');

  const { model, answer } = await generate({ apiKey: settings.ai.apiKey, models: modelsOf(settings), prompt });
  const list = Array.isArray(answer) ? answer : [];
  const o = settings.sessions;

  const results = [];
  units.forEach((u, i) => {
    const r = list.find((x) => x && Number(x.session) === i);
    const pieces = (r && Array.isArray(r.pieces) ? r.pieces : []).filter((p) => p && typeof p.description === 'string' && p.description.trim());
    if (!pieces.length) return;
    const blocks = layoutGroups({
      items: u.items,
      groupOf: u.split ? assignItems(u.items, pieces) : u.items.map(() => 0),
      start: u.start,
      end: u.end,
      minMs: o.minMinutes * S.MIN,
      stepMs: o.roundMinutes * S.MIN,
      maxParts: u.split ? MAX_PIECES : 1,
    });
    const project = projects.get(u.first.projectId);
    const tasks = project ? activeTasks(project) : [];
    const parts = blocks.map((b, k) => {
      const piece = pieces[b.group] || pieces[0];
      const part = {
        id: !u.split ? u.first.id : blocks.length === 1 ? u.first.sessionId : `${u.first.sessionId}#${k}`,
        start: b.start,
        end: b.end,
        description: oneLine(piece.description, 200),
        evidence: toEvidence(b.items.map((x) => u.items[x]), k === 0 ? u.activity : 0),
      };
      if (u.first.autoTask && project) {
        part.taskId = tasks.some((t) => t.id === piece.taskId) ? piece.taskId : guessTask(part, project, catalog.recent);
      }
      return part;
    });
    results.push({ ids: u.drafts.map((d) => d.id), parts });
  });
  return { model, results };
}

const MAX_MERGE_COMMITS = 60;
const MAX_MERGE_PROMPTS = 40;

/**
 * Writes one description for entries the user merged into one, from the entries'
 * descriptions and the commits made during them. Prompts are sent only when there is no
 * commit at all. With `pickTask`, it also picks the project task that fits best.
 * Returns { model, description, taskId } (taskId is null when the AI found none).
 */
async function describeMerge({ entries, projectId, pickTask, catalog, settings }) {
  checkReady(settings);
  const project = catalog.projects.find((p) => p.id === projectId);
  const tasks = pickTask && project ? taskChoices(project, catalog) : [];
  const seen = new Set();
  const commits = entries.flatMap((e) => (e.evidence ? e.evidence.commits : []))
    .sort((a, b) => a.time - b.time)
    .filter((c) => !seen.has(c.text) && seen.add(c.text));
  const prompts = commits.length ? [] : entries.flatMap((e) => (e.evidence ? e.evidence.prompts : [])).sort((a, b) => a.time - b.time);
  const input = {
    project: project ? project.name : '',
    tasks: tasks.length ? tasks : undefined,
    areas: topAreas(entries.flatMap((e) => (e.evidence ? [...e.evidence.commits, ...e.evidence.prompts] : []))),
    branches: branchesOf(entries.flatMap((e) => (e.evidence ? e.evidence.prompts : []))),
    entries: entries.map((e) => ({ from: S.hhmm(e.start), to: S.hhmm(e.end), description: oneLine(e.description || '', 200) })),
    commits: commits.slice(-MAX_MERGE_COMMITS).map((c) => ({ at: S.hhmm(c.time), text: c.text.slice(0, 220) })),
    prompts: prompts.length ? prompts.slice(-MAX_MERGE_PROMPTS).map((p) => ({ at: S.hhmm(p.time), text: p.text.slice(0, 220) })) : undefined,
  };

  const examples = styleExamples(catalog);
  const prompt = [
    'You fill in Clockify time entries for a software developer.',
    'The developer merged the time entries below into ONE entry because they are one piece of work.',
    'Write the description of the merged entry from the entries\' descriptions and the git commits made during them.',
    input.prompts ? 'There are no commits, so the prompts the developer sent to AI coding tools are listed instead.' : null,
    '',
    '- 4 to 14 words, in English, about the feature or fix that was done.',
    '- Cover all of the work: name the shared feature when there is one, otherwise join the main parts briefly.',
    '- Do not repeat the same work twice. Leave out housekeeping like merges, stash or pushing.',
    '- No file paths, no secrets, no quotes, no trailing period.',
    input.areas ? '"areas" are the folders the work changed most.' : null,
    ...(tasks.length ? ['', 'Pick the taskId from "tasks" that fits the merged work.', ...TASK_RULES] : []),
    '',
    `Reply with JSON only: {"description": string${tasks.length ? ', "taskId": string | null' : ''}}`,
    examples.length ? '\nThe developer writes descriptions like these:\n' + examples.map((e) => `- ${e}`).join('\n') : null,
    '\nMerged entries:\n' + JSON.stringify(input),
  ].filter((line) => line !== null).join('\n');

  const { model, answer } = await generate({ apiKey: settings.ai.apiKey, models: modelsOf(settings), prompt });
  const a = Array.isArray(answer) ? answer[0] : answer;
  const description = a && typeof a.description === 'string' ? oneLine(a.description, 200) : '';
  if (!description) throw new Error(`${model} did not return a description.`);
  return { model, description, taskId: a && tasks.some((t) => t.id === a.taskId) ? a.taskId : null };
}

module.exports = { describeDrafts, describeMerge, assignItems };
