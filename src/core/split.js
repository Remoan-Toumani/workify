'use strict';
// Splits one work session into a few entries, one per piece of work.
// Grouping comes from commits (no AI needed) or from the AI; laying the groups out
// in time is the same for both.
const { tokens } = require('./util');

const MIN = 60000;

// "feat(project-management): enhance leads" -> "project-management"
const scopeOf = (subject) => {
  const m = String(subject).match(/^\w+\(([^)]+)\)!?:/);
  return m ? m[1].trim().toLowerCase() : '';
};
const stripPrefix = (subject) => String(subject).replace(/^\w+(\([^)]*\))?!?:\s*/, '');
const words = (subject) => new Set(tokens(stripPrefix(subject)).map((w) => w.replace(/s$/, '')));

// Two commits are about the same work if they share a scope, or most of their words.
function similarCommits(a, b) {
  const sa = scopeOf(a);
  if (sa && sa === scopeOf(b)) return true;
  const A = words(a);
  const B = words(b);
  if (A.size < 2 || B.size < 2) return false;
  let common = 0;
  for (const w of A) if (B.has(w)) common++;
  return common / Math.min(A.size, B.size) >= 0.6;
}

/**
 * Grouping without AI. items: [{ time, kind: 'prompt' | 'commit', text }] in time order.
 * Each commit closes a piece of work, and the prompts before it belong to it. Commits that
 * follow each other closely, or that are about the same thing, stay one piece.
 * Returns the group number of each item.
 */
function groupByCommits(items, { closeGapMs = 15 * MIN } = {}) {
  const groupOf = [];
  const commitsOf = [];
  let open = false;
  let lastCommit = null;
  let g = -1;
  items.forEach((it, i) => {
    const followsCommit = it.kind === 'commit' && lastCommit != null && !open && it.time - lastCommit <= closeGapMs;
    if (!open && !followsCommit) {
      g++;
      commitsOf[g] = [];
      open = true;
    }
    groupOf[i] = g;
    if (it.kind === 'commit') {
      commitsOf[g].push(it.text);
      lastCommit = it.time;
      open = false;
    }
  });

  // Join groups whose commits are about the same work.
  const parent = commitsOf.map((_, k) => k);
  const find = (k) => (parent[k] === k ? k : (parent[k] = find(parent[k])));
  for (let a = 0; a < commitsOf.length; a++) {
    for (let b = a + 1; b < commitsOf.length; b++) {
      if (commitsOf[a].some((x) => commitsOf[b].some((y) => similarCommits(x, y)))) parent[find(b)] = find(a);
    }
  }
  return groupOf.map(find);
}

const roundTo = (ms, step) => Math.round(ms / step) * step;

// Runs of consecutive items in the same group. A run lasts until halfway to the next run;
// the first run starts at the session start and the last one ends at the session end.
function runsOf(items, groupOf, start, end, step) {
  const runs = [];
  items.forEach((it, i) => {
    const r = runs[runs.length - 1];
    if (r && r.group === groupOf[i]) r.last = it.time;
    else runs.push({ group: groupOf[i], first: it.time, last: it.time });
  });
  let prev = start;
  runs.forEach((r, k) => {
    r.start = prev;
    const next = runs[k + 1];
    r.end = next ? Math.min(end, Math.max(prev, roundTo((r.last + next.first) / 2, step))) : end;
    prev = r.end;
  });
  return runs;
}

/**
 * Lays the groups of one session out in time. Every group becomes one block, as long as
 * the time spent on it, and the blocks follow each other from start to end in the order
 * the work began. Groups shorter than minMs, and any beyond maxParts, join the group
 * worked on just before them (or just after, for the first one).
 * Returns [{ group, start, end, items: [index] }].
 */
function layoutGroups({ items, groupOf, start, end, minMs = 15 * MIN, stepMs = 5 * MIN, maxParts = 6 }) {
  if (!items.length) return [{ group: 0, start, end, items: [] }];
  const g = [...groupOf];
  for (;;) {
    const runs = runsOf(items, g, start, end, stepMs);
    const total = new Map();
    for (const r of runs) total.set(r.group, (total.get(r.group) || 0) + r.end - r.start);
    if (total.size <= 1) break;
    const [smallest, ms] = [...total].sort((a, b) => a[1] - b[1])[0];
    if (ms >= minMs && total.size <= maxParts) break;
    const k = runs.findIndex((r) => r.group === smallest);
    const into = (runs[k - 1] || runs.find((r) => r.group !== smallest)).group;
    for (let i = 0; i < g.length; i++) if (g[i] === smallest) g[i] = into;
  }

  const order = [];
  const members = new Map();
  items.forEach((_, i) => {
    if (!members.has(g[i])) {
      members.set(g[i], []);
      order.push(g[i]);
    }
    members.get(g[i]).push(i);
  });
  const runs = runsOf(items, g, start, end, stepMs);
  const length = new Map();
  for (const r of runs) length.set(r.group, (length.get(r.group) || 0) + r.end - r.start);

  let cursor = start;
  return order.map((group, k) => {
    const blockEnd = k === order.length - 1 ? end : cursor + length.get(group);
    const block = { group, start: cursor, end: blockEnd, items: members.get(group) };
    cursor = blockEnd;
    return block;
  });
}

// A draft's prompts and commits as one list in time order, and back.
function evidenceItems(evidence) {
  return [
    ...evidence.prompts.map((p) => ({ ...p, kind: 'prompt' })),
    ...evidence.commits.map((c) => ({ ...c, kind: 'commit' })),
  ].sort((a, b) => a.time - b.time);
}

function toEvidence(items, activity = 0) {
  const strip = ({ kind, ...rest }) => rest;
  return {
    prompts: items.filter((x) => x.kind === 'prompt').map(strip),
    commits: items.filter((x) => x.kind === 'commit').map(strip),
    activity,
  };
}

module.exports = { groupByCommits, layoutGroups, similarCommits, stripPrefix, evidenceItems, toEvidence };
