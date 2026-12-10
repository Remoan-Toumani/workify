'use strict';
const MIN = 60000;

const floorTo = (ms, m) => Math.floor(ms / (m * MIN)) * m * MIN;
const ceilTo = (ms, m) => Math.ceil(ms / (m * MIN)) * m * MIN;

/**
 * Groups events ({ time, kind, project }) into work sessions per project.
 * Events closer than gapMinutes belong to the same session. Each session gets some
 * time before its first event and after its last, and is clipped to the day window.
 * Sessions of different projects never overlap: a later one starts when the earlier ends.
 */
function buildSessions(events, opts = {}, window = null) {
  const o = { gapMinutes: 45, leadMinutes: 10, commitLeadMinutes: 30, tailMinutes: 10, minMinutes: 15, roundMinutes: 5, ...opts };
  const byProject = new Map();
  for (const e of events) {
    if (!byProject.has(e.project)) byProject.set(e.project, []);
    byProject.get(e.project).push(e);
  }

  const raw = [];
  for (const [project, evs] of byProject) {
    evs.sort((a, b) => a.time - b.time);
    let cur = null;
    for (const e of evs) {
      if (cur && e.time - cur.last <= o.gapMinutes * MIN) {
        cur.events.push(e);
        cur.last = e.time;
      } else {
        cur = { project, events: [e], first: e.time, last: e.time };
        raw.push(cur);
      }
    }
  }

  for (const s of raw) {
    const lead = s.events[0].kind === 'commit' ? o.commitLeadMinutes : o.leadMinutes;
    s.start = floorTo(s.first - lead * MIN, o.roundMinutes);
    s.end = ceilTo(s.last + o.tailMinutes * MIN, o.roundMinutes);
    if (s.end - s.start < o.minMinutes * MIN) s.end = s.start + o.minMinutes * MIN;
    if (window) {
      s.start = Math.max(s.start, window.from);
      s.end = Math.min(s.end, window.to);
    }
  }
  raw.sort((a, b) => a.start - b.start);

  const sessions = [];
  const warnings = [];
  let cursor = -Infinity;
  for (const s of raw) {
    const last = sessions[sessions.length - 1];
    if (last && last.project === s.project && s.start <= last.end) {
      last.end = Math.max(last.end, s.end);
      last.events.push(...s.events);
      cursor = Math.max(cursor, last.end);
      continue;
    }
    if (s.start < cursor) {
      if (s.end - cursor < o.minMinutes * MIN) {
        warnings.push({ project: s.project, start: s.start, end: s.end, overlappedWith: last ? last.project : '' });
        continue;
      }
      s.start = cursor;
    }
    sessions.push(s);
    cursor = Math.max(cursor, s.end);
  }
  for (const s of sessions) s.events.sort((a, b) => a.time - b.time);
  return { sessions, warnings };
}

module.exports = { buildSessions };
