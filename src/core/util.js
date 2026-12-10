'use strict';
const path = require('path');

// Paths: compare case-insensitively (Windows), display with an upper-case drive letter.
// Git Bash style paths (/c/Projects/x) are turned into C:\Projects\x.
function normPath(p) {
  let s = String(p);
  if (process.platform === 'win32') s = s.replace(/^\/([a-zA-Z])(\/|$)/, '$1:\\');
  return path.normalize(s).replace(/(.)[\\/]+$/, '$1').replace(/^([a-z]):/, (_, l) => l.toUpperCase() + ':');
}
const pathKey = (p) => normPath(p).toLowerCase();

function isUnder(child, parent) {
  const c = pathKey(child);
  const p = pathKey(parent);
  return c === p || c.startsWith(p + path.sep);
}

// Prompts can contain keys and passwords. Strip anything that looks like one
// before it is shown, stored or sent to an AI provider.
const SECRET_PATTERNS = [
  /\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
  /\b[A-Fa-f0-9]{32,}\b/g,
  /[A-Za-z0-9+/]{40,}={0,2}/g,
  /\b(password|passwd|pwd|secret|token|api[_-]?key)\b\s*[:=]\s*\S+/gi,
];

function redact(text) {
  let t = String(text || '');
  for (const re of SECRET_PATTERNS) t = t.replace(re, '[redacted]');
  return t;
}

function oneLine(text, max = 200) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'add', 'new', 'fix', 'app', 'apps', 'web', 'api',
  'frontend', 'backend', 'front', 'back', 'end', 'main', 'src', 'client', 'server', 'project', 'projects',
  'folder', 'docs', 'documentation', 'next', 'nextjs', 'react', 'version', 'v1', 'v2', 'v3', 'fe', 'be',
]);

function tokens(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9؀-ۿ]+/)
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
}

function deepMerge(base, over) {
  if (Array.isArray(base) || Array.isArray(over)) return over === undefined ? structuredClone(base) : structuredClone(over);
  if (base && typeof base === 'object') {
    const out = {};
    const src = over && typeof over === 'object' ? over : {};
    for (const k of new Set([...Object.keys(base), ...Object.keys(src)])) out[k] = deepMerge(base[k], src[k]);
    return out;
  }
  return over === undefined ? base : over;
}

module.exports = { normPath, pathKey, isUnder, redact, oneLine, tokens, deepMerge };
