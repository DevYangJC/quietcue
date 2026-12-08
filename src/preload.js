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
  transcribe: (wavBytes) => ipcRenderer.invoke('asr:transcribe', wavBytes),
  ask: (payload) => ipcRenderer.invoke('ai:ask', payload),
  cancelAsk: (id) => ipcRenderer.invoke('ai:cancel', id),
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
  onShortcut: (cb) => subscribe('shortcut', cb),
  onState: (cb) => subscribe('app:state', cb),
  onTestAudio: (cb) => subscribe('test:audio', cb),
});
