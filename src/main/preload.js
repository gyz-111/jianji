'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const invoke = (ch, arg) => ipcRenderer.invoke(ch, arg);
const on = (ch, fn) => { const h = (e, d) => fn(d); ipcRenderer.on(ch, h); return () => ipcRenderer.removeListener(ch, h); };

contextBridge.exposeInMainWorld('yg', {
  // state
  getState: () => invoke('state:get'),
  appInfo: () => invoke('app:info'),
  onState: (f) => on('state', f),
  onAssets: (f) => on('assets', f),
  onTransport: (f) => on('transport', f),
  onSelection: (f) => on('selection', f),
  onExport: (f) => on('export', f),
  onView: (f) => on('view', f),
  onAiEvent: (f) => on('ai:listening', f),
  onUiExport: (f) => on('ui:export', f),

  // project
  newProject: (a) => invoke('project:new', a),
  saveProject: (a) => invoke('project:save', a),
  loadProject: () => invoke('project:load'),
  setSettings: (a) => invoke('settings:set', a),

  // media
  pickMedia: () => invoke('media:pick'),
  probe: (f) => invoke('media:probe', f),
  thumbs: (a) => invoke('media:thumb', a),
  wave: (a) => invoke('media:wave', a),
  reveal: (p) => invoke('media:reveal', p),
  openFile: (p) => invoke('media:open', p),

  // timeline ops
  addClip: (a) => invoke('clip:add', a),
  updateClip: (id, patch) => invoke('clip:update', { id, patch }),
  removeClip: (id) => invoke('clip:remove', id),
  splitClip: (id, t) => invoke('clip:split', { id, t }),
  moveClip: (id, patch) => invoke('clip:move', { id, patch }),
  trimClip: (id, patch) => invoke('clip:trim', { id, patch }),
  addTrack: (a) => invoke('track:add', a),
  removeTrack: (id) => invoke('track:remove', id),
  updateTrack: (id, patch) => invoke('track:update', { id, patch }),
  addMarker: (a) => invoke('marker:add', a),
  removeMarker: (id) => invoke('marker:remove', id),
  select: (s) => invoke('selection:set', s),
  seek: (t) => invoke('transport:seek', t),
  setPlaying: (p) => invoke('transport:play', p),
  undo: () => invoke('undo'),
  redo: () => invoke('redo'),

  // render / export
  previewFrame: (a) => invoke('preview:frame', a),
  exportStart: (a) => invoke('export:start', a),
  exportStatus: (id) => invoke('export:status', id),
  exportCancel: (id) => invoke('export:cancel', id),
  exportList: () => invoke('export:list'),

  // AI panel
  aiInvoke: (name, args) => invoke('ai:invoke', { name, args }),
  aiTools: () => invoke('ai:tools'),
  aiEndpoints: () => invoke('ai:endpoints'),
  aiHelp: () => invoke('ai:help'),
  aiLog: (n) => invoke('ai:log', n),

  // window chrome
  winMin: () => ipcRenderer.send('win:min'),
  winMax: () => ipcRenderer.send('win:max'),
  winClose: () => ipcRenderer.send('win:close'),
  winIsMax: () => invoke('win:isMax'),
});
