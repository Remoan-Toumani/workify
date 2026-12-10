'use strict';
const { detectClaudeFolders } = require('./collectors/claude');
const { detectCursorFolders } = require('./collectors/cursor');
const { gitTop } = require('./collectors/git');
const { suggestProject } = require('./match');
const { normPath, pathKey } = require('./util');

// Project folders you used Claude Code or Cursor in recently that have no mapping yet.
async function detectFolders({ days = 30, settings, catalog }) {
  const since = Date.now() - days * 24 * 3600 * 1000;
  const found = new Map();
  const add = (cwd, source, lastActive) => {
    if (!cwd) return;
    const folder = gitTop(cwd) || normPath(cwd);
    const k = pathKey(folder);
    const f = found.get(k) || { path: folder, sources: new Set(), lastActive: 0 };
    f.sources.add(source);
    f.lastActive = Math.max(f.lastActive, lastActive);
    found.set(k, f);
  };
  if (settings.sources.claude) for (const f of await detectClaudeFolders(since)) add(f.cwd, 'Claude Code', f.lastActive);
  if (settings.sources.cursor) {
    try {
      for (const f of detectCursorFolders(since)) add(f.cwd, 'Cursor', f.lastActive);
    } catch { /* Cursor not installed or DB unreadable */ }
  }

  const mapped = new Set(settings.mappings.map((m) => pathKey(m.path)));
  return [...found.entries()]
    .filter(([k]) => !mapped.has(k))
    .map(([, f]) => ({ path: f.path, sources: [...f.sources], lastActive: f.lastActive, suggestion: suggestProject(f.path, catalog) }))
    .sort((a, b) => b.lastActive - a.lastActive);
}

module.exports = { detectFolders };
