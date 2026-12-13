'use strict';
const { app, BrowserWindow, Tray, Menu, ipcMain, Notification, nativeImage, dialog, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const store = require('./store');
const { Clockify, loadCatalog, findWaitingTask, inferDefaultTags, toEntry } = require('../core/clockify');
const { planDay, pushDrafts, entryBody } = require('../core/planner');
const { describeDrafts, describeMerge } = require('../core/ai');
const { detectFolders } = require('../core/detect');
const S = require('../core/shared');
const { createUpdater } = require('./updater');

const ROOT = path.join(__dirname, '..', '..');
const ASSETS = path.join(ROOT, 'assets');
const SNAPSHOT = process.env.WORKIFY_SNAPSHOT; // dev only: render, save a screenshot, quit

let win = null;
let tray = null;
let quitting = false;
let settings = null;
let catalog = null;
let trayHintShown = false;
let lastReminder = '';

let updater = null; // created when the app is ready

// ---------- settings & Clockify ----------

// In development, take the keys from .env the first time so nothing has to be typed twice.
async function importDevEnv() {
  if (app.isPackaged || settings.clockify.apiKey) return;
  const envFile = path.join(ROOT, '.env');
  if (!fs.existsSync(envFile)) return;
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (!m || !m[2]) continue;
    if (m[1] === 'CLOCKIFY_API_KEY') settings.clockify.apiKey = m[2];
    if (m[1] === 'GEMINI_API_KEY' && !settings.ai.apiKey) settings.ai.apiKey = m[2];
  }
  await store.saveSettings(settings);
}

function publicSettings() {
  const s = structuredClone(settings);
  s.hasClockifyKey = !!settings.clockify.apiKey;
  s.hasAiKey = !!settings.ai.apiKey;
  s.clockify.apiKey = '';
  s.ai.apiKey = '';
  return s;
}

const client = () => new Clockify(settings.clockify);

async function getCatalog(refresh = false) {
  if (catalog && !refresh && catalog.workspaceId === (settings.clockify.workspaceId || catalog.workspaceId)) return catalog;
  catalog = await loadCatalog(client(), settings.clockify.workspaceId);
  let changed = false;
  if (!settings.clockify.workspaceId) {
    settings.clockify.workspaceId = catalog.workspaceId;
    changed = true;
  }
  if (!settings.waiting.projectId) {
    const w = findWaitingTask(catalog);
    if (w) {
      Object.assign(settings.waiting, w);
      changed = true;
    }
  }
  if (!settings.tags.learned) {
    Object.assign(settings.tags, inferDefaultTags(catalog, settings.waiting), { learned: true });
    changed = true;
  }
  if (changed) await store.saveSettings(settings);
  return catalog;
}

function applyLoginItem() {
  if (!app.isPackaged) return; // in development this would register electron.exe itself
  app.setLoginItemSettings({ openAtLogin: !!settings.openAtLogin, args: ['--hidden'] });
}

// ---------- IPC ----------

function registerIpc() {
  ipcMain.handle('settings:get', () => publicSettings());

  ipcMain.handle('settings:save', async (_e, incoming) => {
    const keyBefore = settings.clockify.apiKey;
    const wsBefore = settings.clockify.workspaceId;
    const next = structuredClone(incoming);
    delete next.hasClockifyKey;
    delete next.hasAiKey;
    // Empty key fields mean "unchanged": the renderer never receives the saved keys.
    next.clockify.apiKey = incoming.clockify.apiKey || settings.clockify.apiKey;
    next.ai.apiKey = incoming.ai.apiKey || settings.ai.apiKey;
    settings = next;
    await store.saveSettings(settings);
    applyLoginItem();
    if (settings.clockify.apiKey !== keyBefore || settings.clockify.workspaceId !== wsBefore) catalog = null;
    return publicSettings();
  });

  ipcMain.handle('catalog:get', (_e, { refresh } = {}) => getCatalog(refresh));

  ipcMain.handle('plan:day', async (_e, date) => {
    const cat = await getCatalog();
    return planDay({ date, settings, catalog: cat, clockify: client(), ledger: store.loadLedger() });
  });

  ipcMain.handle('plan:describe', async (_e, drafts) => describeDrafts({ drafts, catalog: await getCatalog(), settings }));

  ipcMain.handle('plan:merge', async (_e, req) => describeMerge({ ...req, catalog: await getCatalog(), settings }));

  ipcMain.handle('plan:push', async (_e, drafts) => {
    const cat = await getCatalog();
    const results = await pushDrafts({ drafts, clockify: client(), workspaceId: cat.workspaceId });
    // A merged entry stands for the entries it was made from: record those as sent too,
    // so scanning the day again does not offer them a second time.
    const mergedFrom = new Map(drafts.map((d) => [d.id, d.mergedIds || []]));
    store.recordPushed([...results, ...results.flatMap((r) => mergedFrom.get(r.id).map((id) => ({ ...r, id })))]);
    return results;
  });

  ipcMain.handle('entries:list', async (_e, { page = 1, pageSize = 50 } = {}) => {
    const cat = await getCatalog();
    const raw = await client().listEntries(cat.workspaceId, cat.user.id, page, pageSize);
    return { entries: raw.map(toEntry), hasMore: raw.length === pageSize };
  });

  ipcMain.handle('entries:create', async (_e, entry) => {
    const cat = await getCatalog();
    const created = await client().createTimeEntry(cat.workspaceId, entryBody(entry));
    return { id: created.id };
  });

  ipcMain.handle('entries:delete', async (_e, id) => {
    const cat = await getCatalog();
    await client().deleteTimeEntry(cat.workspaceId, id);
    return true;
  });

  ipcMain.handle('folders:detect', async () => {
    let cat = null;
    try { cat = await getCatalog(); } catch { /* suggestions need Clockify, detection does not */ }
    return detectFolders({ days: 30, settings, catalog: cat });
  });

  ipcMain.handle('folders:pick', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });

  ipcMain.handle('update:status', () => (updater ? updater.status() : { state: 'off' }));
  ipcMain.handle('update:download', () => updater && updater.download());
  ipcMain.handle('update:later', () => updater && updater.later());
}

// ---------- window & tray ----------

function createWindow(show) {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 980,
    minHeight: 600,
    show: false,
    title: 'Workify',
    icon: path.join(ASSETS, 'icon.png'),
    backgroundColor: '#f6f7f9',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.removeMenu();
  win.loadFile(path.join(ROOT, 'src', 'renderer', 'index.html'), {
    query: { date: process.env.WORKIFY_DATE || '', tab: process.env.WORKIFY_TAB || '' },
  });
  win.once('ready-to-show', () => { if (show) win.show(); });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (tray && !trayHintShown) {
      trayHintShown = true;
      tray.displayBalloon({ title: 'Workify is still running', content: 'It stays in the tray to remind you to log your day.', iconType: 'info' });
    }
  });
}

function showWindow(nav) {
  if (!win) createWindow(true);
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (nav) win.webContents.send('nav', nav);
}

function createTray() {
  tray = new Tray(nativeImage.createFromPath(path.join(ASSETS, 'tray.png')));
  tray.setToolTip('Workify');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Workify', click: () => showWindow() },
    { label: "Review today's hours", click: () => showWindow('today') },
    { type: 'separator' },
    { label: 'Quit', click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on('click', () => showWindow());
}

// ---------- end-of-day reminder ----------

function checkReminder() {
  const r = settings.reminder;
  if (!r.enabled || !Notification.isSupported()) return;
  const now = new Date();
  const today = S.logicalToday(settings.day.startHour, now);
  if (lastReminder === today) return;
  const due = S.atTime(today, r.time, settings.day.startHour);
  if (now.getTime() < due || now.getTime() > due + S.HOUR) return;
  lastReminder = today;
  const { from } = S.dayWindow(today, settings.day.startHour);
  const sentToday = Object.values(store.loadLedger()).some((x) => x.at >= from);
  if (sentToday) return;
  const n = new Notification({ title: 'Time to log your day', body: 'Your Clockify entries for today are ready to review.', icon: nativeImage.createFromPath(path.join(ASSETS, 'icon.png')) });
  n.on('click', () => showWindow('today'));
  n.show();
}

// ---------- dev screenshot ----------

async function snapshot() {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const ready = await win.webContents.executeJavaScript('document.body.dataset.ready === "1"').catch(() => false);
    if (ready) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  await new Promise((r) => setTimeout(r, 400));
  if (process.env.WORKIFY_EVAL) {
    console.log('[eval]', JSON.stringify(await win.webContents.executeJavaScript(process.env.WORKIFY_EVAL).catch((e) => String(e))));
  }
  const img = await win.webContents.capturePage();
  fs.writeFileSync(SNAPSHOT, img.toPNG());
  quitting = true;
  app.quit();
}

// ---------- startup ----------

// British English: 24-hour time inputs and day/month dates, whatever the Windows locale.
app.commandLine.appendSwitch('lang', 'en-GB');

// The app used to be called Worklog. Move its data folder once, whole: the saved API keys
// can only be decrypted with the "Local State" file that sits next to them.
function migrateOldDataFolder() {
  const oldDir = path.join(app.getPath('appData'), 'Worklog');
  const newDir = app.getPath('userData');
  if (!fs.existsSync(oldDir) || fs.existsSync(path.join(newDir, 'settings.json'))) return;
  try {
    // Electron creates the new folder empty at startup; rmdirSync only removes it if it is still empty.
    if (fs.existsSync(newDir)) fs.rmdirSync(newDir);
    fs.renameSync(oldDir, newDir);
  } catch {
    app.setPath('userData', oldDir); // in use, or the new folder already exists: keep using the old one
  }
}
migrateOldDataFolder();

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setAppUserModelId('app.workify.desktop');
  app.on('second-instance', () => showWindow());
  app.on('before-quit', () => { quitting = true; });
  app.on('window-all-closed', () => { /* keep running in the tray */ });

  app.whenReady().then(async () => {
    settings = await store.loadSettings();
    await importDevEnv();
    applyLoginItem();
    registerIpc();
    createWindow(!process.argv.includes('--hidden'));
    updater = createUpdater({
      send: (status) => { if (win && !win.isDestroyed()) win.webContents.send('update', status); },
      beforeInstall: () => { quitting = true; },
    });
    if (SNAPSHOT) {
      if (process.env.WORKIFY_UPDATE_TEST) updater.start();
      win.webContents.on('console-message', (...args) => {
        const d = args[0];
        console.log('[renderer]', d && d.message ? d.message : args[2]);
      });
      win.webContents.once('did-finish-load', snapshot);
      return;
    }
    createTray();
    setInterval(checkReminder, 30000);
    checkReminder();
    updater.start();
  });
}
