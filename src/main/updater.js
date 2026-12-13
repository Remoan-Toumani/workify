'use strict';
// Looks for a newer Workify on GitHub Releases and installs it when you choose "Update now".
// Each release carries latest.yml (made by `npm run dist`), which names the installer and its
// SHA-512; electron-updater checks the download against it before running the installer.
//
// Only the installed app checks for updates. In development it is off, unless
// WORKIFY_UPDATE_TEST names an update config file; then it stops before installing.
const { app } = require('electron');

const RELEASES = 'https://github.com/Remoan-Toumani/workify/releases';
const FIRST_CHECK_MS = 4000;
const CHECK_EVERY_MS = 6 * 3600 * 1000;

const OFF = { status: () => ({ state: 'off' }), start() {}, download() {}, later() {} };

function createUpdater({ send, beforeInstall }) {
  const testConfig = process.env.WORKIFY_UPDATE_TEST;
  if (!app.isPackaged && !testConfig) return OFF;

  const { autoUpdater } = require('electron-updater');
  autoUpdater.autoDownload = false; // only when you choose "Update now"
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.logger = null;
  if (testConfig) {
    autoUpdater.forceDevUpdateConfig = true;
    autoUpdater.updateConfigPath = testConfig;
  }

  // state: idle | available | downloading | installing | error
  let status = { state: 'idle', current: app.getVersion() };
  let dismissed = ''; // the version you chose "Later" for, until the app restarts
  const set = (next) => {
    status = { ...next, current: app.getVersion() };
    send(status);
  };
  const busy = () => status.state === 'downloading' || status.state === 'installing';

  autoUpdater.on('update-available', (info) => {
    if (busy() || info.version === dismissed) return;
    set({ state: 'available', version: info.version, notesUrl: `${RELEASES}/tag/v${info.version}` });
  });
  autoUpdater.on('download-progress', (p) => {
    if (status.state === 'downloading') set({ ...status, percent: Math.floor(p.percent) });
  });
  autoUpdater.on('update-downloaded', () => {
    set({ ...status, state: 'installing', percent: 100 });
    if (testConfig) return; // a test never installs anything
    setTimeout(() => {
      beforeInstall();
      autoUpdater.quitAndInstall(true, true); // silent install, then start Workify again
    }, 1500);
  });
  // A failed check (offline, GitHub down) stays quiet. A failed download is shown.
  autoUpdater.on('error', (err) => {
    if (status.state === 'downloading') set({ ...status, state: 'error', message: String((err && err.message) || err).split('\n')[0].slice(0, 200) });
  });

  const check = () => {
    if (!busy()) autoUpdater.checkForUpdates().catch(() => { /* reported through 'error' */ });
  };

  return {
    status: () => status,
    start() {
      setTimeout(check, FIRST_CHECK_MS);
      setInterval(check, CHECK_EVERY_MS);
    },
    download() {
      if (status.state !== 'available' && status.state !== 'error') return;
      set({ ...status, state: 'downloading', percent: 0, message: '' });
      autoUpdater.downloadUpdate().catch((err) => {
        if (status.state === 'downloading') set({ ...status, state: 'error', message: String((err && err.message) || err).split('\n')[0].slice(0, 200) });
      });
    },
    later() {
      if (busy()) return;
      dismissed = status.version || '';
      set({ state: 'idle' });
    },
  };
}

module.exports = { createUpdater, RELEASES };
