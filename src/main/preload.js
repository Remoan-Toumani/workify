'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (s) => ipcRenderer.invoke('settings:save', s),
  getCatalog: (refresh) => ipcRenderer.invoke('catalog:get', { refresh: !!refresh }),
  planDay: (date) => ipcRenderer.invoke('plan:day', date),
  describe: (drafts) => ipcRenderer.invoke('plan:describe', drafts),
  describeMerge: (req) => ipcRenderer.invoke('plan:merge', req),
  push: (drafts) => ipcRenderer.invoke('plan:push', drafts),
  listEntries: (page, pageSize) => ipcRenderer.invoke('entries:list', { page, pageSize }),
  createEntry: (entry) => ipcRenderer.invoke('entries:create', entry),
  deleteEntry: (id) => ipcRenderer.invoke('entries:delete', id),
  detectFolders: () => ipcRenderer.invoke('folders:detect'),
  pickFolder: () => ipcRenderer.invoke('folders:pick'),
  onNavigate: (cb) => ipcRenderer.on('nav', (_e, where) => cb(where)),
  getUpdate: () => ipcRenderer.invoke('update:status'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  updateLater: () => ipcRenderer.invoke('update:later'),
  onUpdate: (cb) => ipcRenderer.on('update', (_e, status) => cb(status)),
});
