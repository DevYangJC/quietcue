'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, cb) {
  const handler = (_e, data) => cb(data);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

contextBridge.exposeInMainWorld('qc', {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  transcribe: (wavBytes, provider) => ipcRenderer.invoke('asr:transcribe', wavBytes, provider),
  ask: (payload) => ipcRenderer.invoke('ai:ask', payload),
  cancelAsk: (id) => ipcRenderer.invoke('ai:cancel', id),
  asrStreamStart: (who, opts) => ipcRenderer.invoke('asr:stream-start', who, opts),
  asrStreamPush: (id, samples, voiced) => ipcRenderer.send('asr:stream-push', id, samples, voiced),
  asrStreamStop: (id) => ipcRenderer.invoke('asr:stream-stop', id),
  saveSession: (session) => ipcRenderer.invoke('sessions:save', session),
  saveSessionSync: (session) => ipcRenderer.sendSync('sessions:save-sync', session),
  listSessions: () => ipcRenderer.invoke('sessions:list'),
  getSession: (id) => ipcRenderer.invoke('sessions:get', id),
  renameSession: (id, title) => ipcRenderer.invoke('sessions:rename', id, title),
  removeSession: (id) => ipcRenderer.invoke('sessions:remove', id),
  summarizeSession: (id) => ipcRenderer.invoke('sessions:summarize', id),
  exportSession: (id) => ipcRenderer.invoke('sessions:export', id),
  profile: (action, arg) => ipcRenderer.invoke('profiles:do', action, arg),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  applyUpdate: () => ipcRenderer.invoke('update:apply'),
  testDeepseek: () => ipcRenderer.invoke('test:deepseek'),
  testAsr: () => ipcRenderer.invoke('test:asr'),
  pickFiles: () => ipcRenderer.invoke('files:pick'),
  extractFiles: (list, opts) => ipcRenderer.invoke('files:extract', list, opts),
  permStatus: () => ipcRenderer.invoke('perm:status'),
  askMic: () => ipcRenderer.invoke('perm:askMic'),
  openPrivacy: (which) => ipcRenderer.invoke('perm:open', which),
  hide: () => ipcRenderer.invoke('win:hide'),
  setClickThrough: (on) => ipcRenderer.invoke('win:clickThrough', on),
  getState: () => ipcRenderer.invoke('app:state'),
  quit: () => ipcRenderer.invoke('app:quit'),
  relaunch: () => ipcRenderer.invoke('app:relaunch'),
  onAiEvent: (cb) => subscribe('ai:event', cb),
  onAsrEvent: (cb) => subscribe('asr:event', cb),
  onUpdate: (cb) => subscribe('update:state', cb),
  onShortcut: (cb) => subscribe('shortcut', cb),
  onState: (cb) => subscribe('app:state', cb),
  onTestAudio: (cb) => subscribe('test:audio', cb),
});
