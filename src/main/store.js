'use strict';
const { app, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');
const DEFAULTS = require('../core/defaults');
const { deepMerge } = require('../core/util');

const file = (name) => path.join(app.getPath('userData'), name);

function readJson(name, fallback) {
  try { return JSON.parse(fs.readFileSync(file(name), 'utf8')); } catch { return fallback; }
}

function writeJson(name, data) {
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  const tmp = file(name) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file(name));
}

// API keys are encrypted with Windows DPAPI (safeStorage) before they touch the disk.
async function encrypt(s) {
  if (!s) return '';
  if (!(await safeStorage.isAsyncEncryptionAvailable())) return 'raw:' + s;
  return 'enc:' + (await safeStorage.encryptStringAsync(s)).toString('base64');
}

async function decrypt(s) {
  if (!s) return '';
  if (s.startsWith('enc:')) {
    try { return (await safeStorage.decryptStringAsync(Buffer.from(s.slice(4), 'base64'))).result; } catch { return ''; }
  }
  return s.startsWith('raw:') ? s.slice(4) : s;
}

async function loadSettings() {
  const s = deepMerge(DEFAULTS, readJson('settings.json', {}));
  s.clockify.apiKey = await decrypt(s.clockify.apiKey);
  s.ai.apiKey = await decrypt(s.ai.apiKey);
  return s;
}

async function saveSettings(s) {
  const copy = structuredClone(s);
  copy.clockify.apiKey = await encrypt(s.clockify.apiKey);
  copy.ai.apiKey = await encrypt(s.ai.apiKey);
  writeJson('settings.json', copy);
}

// Draft ids already sent to Clockify, so a day is never sent twice.
function loadLedger() {
  return readJson('ledger.json', {});
}

function recordPushed(results) {
  const ledger = loadLedger();
  for (const r of results) if (r.ok) ledger[r.id] = { clockifyId: r.clockifyId, at: Date.now() };
  writeJson('ledger.json', ledger);
}

module.exports = { loadSettings, saveSettings, loadLedger, recordPushed };
