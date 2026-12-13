'use strict';

const DEFAULT_BASE = 'https://api.clockify.me/api/v1';
const PAGE = 200;

// Clockify wants "yyyy-MM-ddTHH:mm:ssZ", without milliseconds.
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

class Clockify {
  constructor({ apiKey, baseUrl }) {
    if (!apiKey) throw new Error('Add your Clockify API key in Settings.');
    this.key = apiKey;
    this.base = (baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  }

  async req(method, path, body) {
    const res = await this.send(method, path, body);
    const text = await res.text();
    if (!res.ok) {
      let msg = text;
      try { msg = JSON.parse(text).message || text; } catch { /* keep raw text */ }
      if (res.status === 401) msg = 'the API key was rejected. Check it in Settings.';
      throw new Error(`Clockify ${res.status}: ${String(msg).slice(0, 300)}`);
    }
    return text ? JSON.parse(text) : null;
  }

  // Retries dropped connections, rate limits and server errors. A POST is retried only
  // when the request never reached Clockify, so an entry is never created twice.
  async send(method, path, body) {
    const init = {
      method,
      headers: { 'X-Api-Key': this.key, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    };
    for (let attempt = 1; ; attempt++) {
      let res;
      try {
        res = await fetch(this.base + path, init);
      } catch (err) {
        const neverSent = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|before secure TLS/i.test(String(err.cause && (err.cause.code + err.cause.message)));
        if (attempt >= 3 || (method !== 'GET' && !neverSent)) throw new Error(`Could not reach Clockify: ${(err.cause && err.cause.message) || err.message}`);
        await new Promise((r) => setTimeout(r, 800 * attempt));
        continue;
      }
      const retryable = res.status === 429 || (res.status >= 500 && method === 'GET');
      if (!retryable || attempt >= 3) return res;
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }

  async all(path) {
    const out = [];
    const sep = path.includes('?') ? '&' : '?';
    for (let page = 1; page < 100; page++) {
      const batch = await this.req('GET', `${path}${sep}page=${page}&page-size=${PAGE}`);
      out.push(...batch);
      if (batch.length < PAGE) break;
    }
    return out;
  }

  user() { return this.req('GET', '/user'); }
  workspaces() { return this.req('GET', '/workspaces'); }

  // hydrated=true embeds tasks. The per-project tasks endpoint is admin-only (403 for members).
  projects(ws) { return this.all(`/workspaces/${ws}/projects?archived=false&hydrated=true`); }

  tags(ws) { return this.all(`/workspaces/${ws}/tags?archived=false`); }

  timeEntries(ws, userId, from, to) {
    return this.all(`/workspaces/${ws}/user/${userId}/time-entries?start=${iso(from)}&end=${iso(to)}`);
  }

  // Your last 200 entries: style examples for the AI, what each task covers, usual tags.
  recentEntries(ws, userId, count = 200) {
    return this.req('GET', `/workspaces/${ws}/user/${userId}/time-entries?page-size=${count}`);
  }

  createTimeEntry(ws, entry) { return this.req('POST', `/workspaces/${ws}/time-entries`, entry); }

  deleteTimeEntry(ws, id) { return this.req('DELETE', `/workspaces/${ws}/time-entries/${id}`); }

  // One page of your entries, newest first, with project, task and tag names filled in.
  listEntries(ws, userId, page, pageSize) {
    return this.req('GET', `/workspaces/${ws}/user/${userId}/time-entries?hydrated=true&page=${page}&page-size=${pageSize}`);
  }
}

function toEntry(e) {
  const end = e.timeInterval.end ? Date.parse(e.timeInterval.end) : null;
  return {
    id: e.id,
    start: Date.parse(e.timeInterval.start),
    end,
    running: !end,
    description: e.description || '',
    projectId: e.projectId || '',
    projectName: (e.project && e.project.name) || '',
    projectColor: (e.project && e.project.color) || '',
    taskId: e.taskId || '',
    taskName: (e.task && e.task.name) || '',
    tagIds: e.tagIds || [],
    tagNames: (e.tags || []).map((t) => t.name),
    billable: !!e.billable,
  };
}

async function loadCatalog(client, preferredWorkspaceId) {
  const user = await client.user();
  const workspaces = (await client.workspaces()).map((w) => ({ id: w.id, name: w.name }));
  const workspaceId = workspaces.some((w) => w.id === preferredWorkspaceId)
    ? preferredWorkspaceId
    : user.activeWorkspace || user.defaultWorkspace || (workspaces[0] && workspaces[0].id);
  const projects = (await client.projects(workspaceId)).map((p) => ({
    id: p.id,
    name: p.name,
    color: p.color,
    billable: p.billable,
    tasks: (p.tasks || []).map((t) => ({ id: t.id, name: t.name, status: t.status })),
  }));
  const tags = (await client.tags(workspaceId)).filter((t) => !t.archived).map((t) => ({ id: t.id, name: t.name }));
  const recent = (await client.recentEntries(workspaceId, user.id)).map((e) => ({
    projectId: e.projectId,
    taskId: e.taskId,
    description: e.description || '',
    billable: e.billable,
    tagIds: e.tagIds || [],
  }));
  // The first day of the week as set in your Clockify profile, so week totals match Clockify's.
  const weekStart = (user.settings && user.settings.weekStart) || 'MONDAY';
  return { user: { id: user.id, name: user.name, weekStart }, workspaces, workspaceId, projects, tags, recent, fetchedAt: Date.now() };
}

// The tags you usually put on work entries and on waiting entries, from your recent history.
function inferDefaultTags(catalog, waiting) {
  const known = new Set(catalog.tags.map((t) => t.id));
  const mostCommon = (entries) => {
    const counts = new Map();
    for (const e of entries) {
      const k = JSON.stringify(e.tagIds.filter((id) => known.has(id)).sort());
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    return best ? JSON.parse(best[0]) : [];
  };
  const isWaiting = (e) => (waiting && waiting.taskId && e.taskId === waiting.taskId) || /waiting/i.test(e.description);
  return {
    work: mostCommon(catalog.recent.filter((e) => e.billable && !isWaiting(e))),
    waiting: mostCommon(catalog.recent.filter(isWaiting)),
  };
}

// Finds the "Waiting for tasks" task so the user doesn't have to pick it by hand.
function findWaitingTask(catalog) {
  for (const p of catalog.projects) {
    const t = p.tasks.find((x) => /waiting/i.test(x.name) && x.status !== 'DONE');
    if (t) return { projectId: p.id, taskId: t.id };
  }
  return null;
}

module.exports = { Clockify, loadCatalog, findWaitingTask, inferDefaultTags, toEntry, iso };
