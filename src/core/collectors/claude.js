'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { isUnder } = require('../util');

// Claude Code keeps one JSONL transcript per session under ~/.claude/projects/<encoded-path>/.
function claudeProjectsDir() {
  const base = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(base, 'projects');
}

// Not real prompts: slash-command plumbing, interruptions, injected reminders.
const SKIP_PREFIXES = [
  '<command-', '<local-command', '<system-reminder', '<task-notification', 'Caveat:', '[Request interrupted',
  'This session is being continued from a previous conversation',
];

function extractText(content) {
  if (typeof content === 'string') return { text: content, toolResult: false };
  if (!Array.isArray(content)) return { text: '', toolResult: false };
  return {
    toolResult: content.some((c) => c && c.type === 'tool_result'),
    text: content.filter((c) => c && c.type === 'text').map((c) => c.text).join('\n'),
  };
}

// Files Claude edited in one reply, relative to the project folder. Files outside it are left out.
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
function editedFiles(o) {
  const content = o.message && Array.isArray(o.message.content) ? o.message.content : [];
  return content
    .filter((c) => c && c.type === 'tool_use' && EDIT_TOOLS.has(c.name) && c.input)
    .map((c) => c.input.file_path || c.input.notebook_path)
    .filter((f) => typeof f === 'string' && isUnder(f, o.cwd))
    .map((f) => path.relative(o.cwd, f).replace(/\\/g, '/'));
}

function recentTranscripts(root, sinceMs) {
  const files = [];
  if (!fs.existsSync(root)) return files;
  for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const full = path.join(root, dir.name);
    for (const name of fs.readdirSync(full)) {
      if (!name.endsWith('.jsonl')) continue;
      const file = path.join(full, name);
      const { mtimeMs } = fs.statSync(file);
      if (mtimeMs >= sinceMs) files.push({ file, dir: dir.name, mtimeMs });
    }
  }
  return files;
}

async function readTranscript(file, from, to, out) {
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  const seenMinute = new Set();
  let lastPrompt = null; // the edits Claude makes belong to the prompt they answer
  for await (const line of rl) {
    // Lines can be huge (tool output): check the time before parsing the JSON.
    const at = line.indexOf('"timestamp":"');
    if (at === -1) continue;
    const quick = Date.parse(line.slice(at + 13, at + 13 + 30).split('"')[0]);
    if (!(quick >= from && quick < to)) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const time = Date.parse(o.timestamp);
    if (!(time >= from && time < to) || !o.cwd) continue;

    if (o.type === 'user' && o.message && o.message.role === 'user' && !o.isSidechain && !o.isMeta && !o.isCompactSummary) {
      const { text, toolResult } = extractText(o.message.content);
      const t = text.trim();
      if (!toolResult && t) {
        lastPrompt = null;
        if (!SKIP_PREFIXES.some((p) => t.startsWith(p))) {
          lastPrompt = { time, source: 'claude', kind: 'prompt', text: t, cwd: o.cwd, branch: o.gitBranch || '', files: [] };
          out.push(lastPrompt);
        }
        continue;
      }
    }
    if (o.type === 'assistant' && lastPrompt && lastPrompt.files.length < 200) lastPrompt.files.push(...editedFiles(o));
    // Anything else Claude did (replies, tool calls) counts as activity, at most once a minute.
    if (o.type === 'user' || o.type === 'assistant') {
      const k = Math.floor(time / 60000);
      if (seenMinute.has(k)) continue;
      seenMinute.add(k);
      out.push({ time, source: 'claude', kind: 'activity', cwd: o.cwd });
    }
  }
}

async function collectClaude({ from, to, root = claudeProjectsDir() }) {
  const out = [];
  for (const { file } of recentTranscripts(root, from)) await readTranscript(file, from, to, out);
  return out;
}

// Folders Claude Code was used in since sinceMs: one cwd per project directory.
async function detectClaudeFolders(sinceMs, root = claudeProjectsDir()) {
  const latest = new Map();
  for (const f of recentTranscripts(root, sinceMs)) {
    const cur = latest.get(f.dir);
    if (!cur || f.mtimeMs > cur.mtimeMs) latest.set(f.dir, f);
  }
  const found = [];
  for (const f of latest.values()) {
    const rl = readline.createInterface({ input: fs.createReadStream(f.file, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of rl) {
      const m = line.match(/"cwd":"((?:[^"\\]|\\.)*)"/);
      if (m) {
        found.push({ cwd: JSON.parse(`"${m[1]}"`), lastActive: f.mtimeMs });
        break;
      }
    }
    rl.close();
  }
  return found;
}

module.exports = { collectClaude, detectClaudeFolders, claudeProjectsDir };
