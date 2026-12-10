'use strict';
const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');

// Cursor keeps chats in a SQLite DB (often several GB). Only indexed lookups are used:
//   composerHeaders              one row per chat: workspace folder, created/updated times (newer Cursor)
//   cursorDiskKV composerData:<id>   the chat, with a header per message (type 1 = user, createdAt)
//   cursorDiskKV bubbleId:<chat>:<msg>  a full message, read only when the header lacks text or time

function cursorUserDir() {
  return path.join(process.env.APPDATA || '', 'Cursor', 'User');
}

const asText = (v) => (typeof v === 'string' ? v : Buffer.from(v).toString('utf8'));

function parse(v) {
  try { return JSON.parse(asText(v)); } catch { return null; }
}

function openGlobalDb(userDir) {
  const file = path.join(userDir, 'globalStorage', 'state.vscdb');
  if (!fs.existsSync(file)) return null;
  const { DatabaseSync } = require('node:sqlite');
  return new DatabaseSync(file, { readOnly: true });
}

function workspaceFolders(userDir) {
  const map = new Map();
  const root = path.join(userDir, 'workspaceStorage');
  if (!fs.existsSync(root)) return map;
  for (const id of fs.readdirSync(root)) {
    try {
      const wj = JSON.parse(fs.readFileSync(path.join(root, id, 'workspace.json'), 'utf8'));
      const uri = wj.folder || wj.workspace;
      if (uri && uri.startsWith('file:')) map.set(id, fileURLToPath(uri));
    } catch { /* not a folder workspace */ }
  }
  return map;
}

function folderOf(meta) {
  if (!meta) return null;
  const ws = meta.workspaceIdentifier;
  return (ws && ws.uri && ws.uri.fsPath) || (meta.trackedGitRepos && meta.trackedGitRepos[0] && meta.trackedGitRepos[0].repoPath) || null;
}

function listChats(db) {
  const hasHeaders = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='composerHeaders'").get();
  if (hasHeaders) {
    return db.prepare('SELECT composerId, workspaceId, createdAt, lastUpdatedAt, value FROM composerHeaders').all().map((r) => {
      const v = parse(r.value) || {};
      return {
        id: r.composerId,
        workspaceId: r.workspaceId,
        createdAt: r.createdAt || v.createdAt || 0,
        updatedAt: r.lastUpdatedAt || v.lastUpdatedAt || v.conversationCheckpointLastUpdatedAt || null,
        folder: folderOf(v),
      };
    });
  }
  // Older Cursor: no header table, read the chats themselves.
  return db.prepare("SELECT key, value FROM cursorDiskKV WHERE key >= 'composerData:' AND key < 'composerData;'").all().map((r) => {
    const v = parse(r.value) || {};
    return { id: r.key.slice('composerData:'.length), createdAt: v.createdAt || 0, updatedAt: v.lastUpdatedAt || null, folder: folderOf(v) };
  });
}

async function collectCursor({ from, to, userDir = cursorUserDir() }) {
  const db = openGlobalDb(userDir);
  if (!db) return [];
  try {
    let wsMap = null;
    const getKV = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?');
    const out = [];
    for (const chat of listChats(db)) {
      if (chat.createdAt && chat.createdAt >= to) continue;
      if (chat.updatedAt && chat.updatedAt < from) continue;
      const row = getKV.get('composerData:' + chat.id);
      const data = row && parse(row.value);
      if (!data || (data.lastUpdatedAt && data.lastUpdatedAt < from)) continue;

      let folder = chat.folder || folderOf(data);
      if (!folder && chat.workspaceId) folder = (wsMap ||= workspaceFolders(userDir)).get(chat.workspaceId);
      if (!folder) continue;

      const messages = Array.isArray(data.fullConversationHeadersOnly) ? data.fullConversationHeadersOnly
        : Array.isArray(data.conversation) ? data.conversation : [];
      for (const m of messages) {
        let time = Date.parse(m.createdAt) || (m.timingInfo && m.timingInfo.clientStartTime) || 0;
        let text = m.text || (m.grouping && m.grouping.textPreview) || '';
        if ((!time || (m.type === 1 && !text)) && m.bubbleId) {
          const b = getKV.get(`bubbleId:${data.composerId || chat.id}:${m.bubbleId}`);
          const full = b && parse(b.value);
          if (full) {
            time = time || Date.parse(full.createdAt) || (full.timingInfo && full.timingInfo.clientStartTime) || 0;
            text = text || full.text || '';
          }
        }
        if (!(time >= from && time < to)) continue;
        if (m.type === 1 && text.trim()) out.push({ time, source: 'cursor', kind: 'prompt', text: text.trim(), cwd: folder });
        else out.push({ time, source: 'cursor', kind: 'activity', cwd: folder });
      }
    }
    return out;
  } finally {
    db.close();
  }
}

function detectCursorFolders(sinceMs, userDir = cursorUserDir()) {
  const db = openGlobalDb(userDir);
  if (!db) return [];
  try {
    let wsMap = null;
    const found = [];
    for (const chat of listChats(db)) {
      const last = chat.updatedAt || chat.createdAt;
      if (!last || last < sinceMs) continue;
      let folder = chat.folder;
      if (!folder && chat.workspaceId) folder = (wsMap ||= workspaceFolders(userDir)).get(chat.workspaceId);
      if (folder) found.push({ cwd: folder, lastActive: last });
    }
    return found;
  } finally {
    db.close();
  }
}

module.exports = { collectCursor, detectCursorFolders };
