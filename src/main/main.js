'use strict';
/**
 * YGCut Electron main process.
 * Owns the single source-of-truth Store + tool registry + AI RPC servers,
 * and bridges them to the renderer over IPC.
 */
const path = require('path');
const fs = require('fs');
const {
  app, BrowserWindow, ipcMain, dialog, shell, Menu, clipboard,
} = require('electron');

const M = require('../core/project');
const { Store, appDirs } = require('../core/store');
const ff = require('../core/ffmpeg');
const proxy = require('../core/proxy');
const { buildRegistry } = require('../core/tools');
const { RpcHub } = require('./rpc');

const store = new Store();
let registry = null;
let hub = null;
let win = null;
const AI_PORT = Number(process.env.YGCUT_RPC_PORT || 52717);

/** proxy resolution: big sources get a taller proxy so scrubbing still looks sharp */
function proxyHeightFor(info) {
  const h = info.height || 1080;
  if (h > 1440) return 720;
  if (h > 900) return 540;
  return 480;
}

function send(channel, payload) {
  try { if (win && !win.isDestroyed()) win.webContents.send(channel, payload); } catch (e) { /* ignore */ }
}

function broadcastState() {
  send('state', store.stateSummary());
}

/* ------------------------------------------------------------------ *
 *  IPC surface used by the renderer (same semantics as AI tools)
 * ------------------------------------------------------------------ */
function ipc(name, fn) { ipcMain.handle(name, async (ev, arg) => { try { const r = await fn(arg); return { ok: true, result: r }; } catch (e) { return { ok: false, error: String(e && e.message ? e.message : e) }; } }); }

function wireIpc() {
  ipc('state:get', () => store.stateSummary());
  ipc('project:new', (a) => { store.project = M.newProject({ name: a?.name, fps: a?.fps }); M.normalize(store.project); store.clearAssets(); broadcastState(); return store.stateSummary(); });
  ipc('project:save', async (a) => {
    let file = a?.file;
    if (!file) {
      const r = await dialog.showSaveDialog(win, { title: '保存项目', defaultPath: `${store.project.name}.ygcut.json`, filters: [{ name: 'YGCut Project', extensions: ['ygcut.json', 'json'] }] });
      if (r.canceled) return { cancelled: true };
      file = r.filePath;
    }
    return store.save(file);
  });
  ipc('project:load', async () => {
    const r = await dialog.showOpenDialog(win, { title: '打开项目', filters: [{ name: 'YGCut Project', extensions: ['ygcut.json', 'json'] }], properties: ['openFile'] });
    if (r.canceled) return { cancelled: true };
    const out = store.load(r.filePaths[0]);
    broadcastState();
    return out;
  });
  ipc('media:pick', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: '导入素材',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '媒体文件', extensions: ['mp4', 'mov', 'mkv', 'webm', 'avi', 'flv', 'wmv', 'm4v', 'ts', 'gif', 'mp3', 'wav', 'aac', 'm4a', 'flac', 'ogg', 'opus', 'jpg', 'jpeg', 'png', 'bmp', 'webp', 'tif'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (r.canceled) return { cancelled: true, assets: [] };
    const imported = []; const errors = [];
    for (const f of r.filePaths) {
      try { imported.push(await store.registerAsset(f, ff.probe)); } catch (e) { errors.push({ file: f, error: String(e.message) }); }
    }
    send('assets', { assets: store.assetList() });
    return { imported, errors };
  });
  ipc('media:probe', (f) => ff.probe(f));
  ipc('media:thumb', ({ file, count }) => ff.thumbnails(file, count || 20));
  ipc('media:wave', ({ file }) => ff.waveform(file, { width: 1200 }));
  ipc('media:reveal', (p) => { if (p && fs.existsSync(path.resolve(p))) shell.showItemInFolder(path.resolve(p)); return true; });
  ipc('media:open', async (p) => { if (p) await shell.openPath(path.resolve(p)); return true; });
  ipc('preview:frame', (a) => ff.previewFrame(store.project, a.t, { scale: a.scale || 0.42 }));
  ipc('export:start', async (a) => {
    const jobId = `exp_${Date.now().toString(36)}`;
    const p = { ...a, jobId };
    if (!p.output) {
      const r = await dialog.showSaveDialog(win, { title: '导出视频', defaultPath: `${store.project.name || 'export'}.mp4`, filters: [{ name: 'MP4', extensions: ['mp4'] }, { name: 'WebM', extensions: ['webm'] }] });
      if (r.canceled) return { cancelled: true };
      p.output = r.filePath;
    }
    ff.exportVideo(store.project, p).then((res) => send('export', res)).catch((e) => send('export', { id: jobId, status: 'failed', error: String(e.message) }));
    return { jobId, output: p.output };
  });
  ipc('export:status', (id) => ff.exportStatus(id));
  ipc('export:cancel', (id) => ff.exportCancel(id));
  ipc('export:list', () => ff.exportList());
  ipc('transport:seek', (t) => store.seek(t));
  ipc('transport:play', (p) => store.setPlaying(p));
  ipc('selection:set', (s) => store.select(s));
  ipc('undo', () => { const r = store.undo(); if (r.undone) broadcastState(); return r; });
  ipc('redo', () => { const r = store.redo(); if (r.undone) broadcastState(); return r; });
  ipc('ai:invoke', async ({ name, args }) => await registry.invoke(name, args || {}));
  ipc('ai:tools', () => registry.names().map((n) => ({ name: n, description: registry.tools[n].description, params: registry.tools[n].params })));
  ipc('ai:endpoints', () => hub ? hub.transports() : {});
  ipc('ai:help', () => hub ? hub.helpText() : '');
  ipc('ai:log', (limit) => hub ? hub.callLog.slice(-(limit || 40)) : []);
  ipc('app:info', () => ({
    version: app.getVersion(), path: app.getAppPath(), electron: process.versions.electron,
    node: process.versions.node, chrome: process.versions.chrome, platform: process.platform,
    home: require('os').homedir(), desktop: app.getPath('desktop'),
    ffmpeg: ff.locateBin(), fonts: ff.findFont(), data: appDirs().base, port: hub ? hub.bound.tcp : AI_PORT,
  }));
  ipc('clip:add', (a) => { const c = store.addClip(a); broadcastState(); return c; });
  ipc('clip:update', ({ id, patch }) => { const c = store.updateClip(id, patch); broadcastState(); return c; });
  ipc('clip:remove', (id) => { const r = store.removeClip(id); broadcastState(); return r; });
  ipc('clip:split', ({ id, t }) => { const r = store.splitClip(id, t); broadcastState(); return r; });
  ipc('clip:move', ({ id, patch }) => { const r = store.moveClip(id, patch); broadcastState(); return r; });
  ipc('clip:trim', ({ id, patch }) => { const r = store.trimClip(id, patch); broadcastState(); return r; });
  ipc('track:add', (a) => { const t = store.addTrack(a.kind, a); broadcastState(); return t; });
  ipc('track:remove', (id) => { const r = store.removeTrack(id); broadcastState(); return r; });
  ipc('track:update', ({ id, patch }) => { const t = store.updateTrack(id, patch); broadcastState(); return t; });
  ipc('marker:add', (a) => { const m = store.addMarker(a.time, a.label, a.color); broadcastState(); return m; });
  ipc('marker:remove', (id) => { const r = store.removeMarker(id); broadcastState(); return r; });
  ipc('settings:set', (a) => { const r = store.setSettings(a); broadcastState(); return r; });
}

/* ------------------------------------------------------------------ *
 *  window
 * ------------------------------------------------------------------ */
function createWindow() {
  const bg = '#0b0d12';
  const iconPath = path.join(__dirname, '..', '..', 'build', 'icon.ico');
  win = new BrowserWindow({
    width: 1560,
    height: 960,
    minWidth: 1120,
    minHeight: 700,
    show: false,
    frame: false,
    titleBarStyle: 'hidden',
    backgroundColor: bg,
    ...(fs.existsSync(iconPath) ? { icon: iconPath } : {}),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      devTools: true,
      backgroundThrottling: false,
    },
  });
  win.once('ready-to-show', () => { win.show(); broadcastState(); send('assets', { assets: store.assetList() }); });
  // Quit cleanly. The old handler called preventDefault() then app.quit(), which
  // re-entered this same handler forever and made the window unclosable.
  win.on('close', () => {
    try {
      if (store.project.revision > 0) store.save();
    } catch (err) { /* ignore */ }
  });
  win.on('closed', () => { win = null; });
  win.webContents.on('render-process-gone', () => { win.reload(); });
  win.webContents.setWindowOpenHandler(({ url: u }) => { try { shell.openExternal(u); } catch (e) { /* ignore */ } return { action: 'deny' }; });

  const idx = path.join(__dirname, '..', 'renderer', 'index.html');
  win.loadFile(idx).catch(() => { win.loadURL('data:text/html,<h2 style="color:#fff;font-family:sans-serif;padding:40px">renderer/index.html 缺失</h2>'); });

  // window frame controls
  ipcMain.on('win:min', () => win?.minimize());
  ipcMain.on('win:max', () => { if (!win) return; win.isMaximized() ? win.unmaximize() : win.maximize(); });
  ipcMain.on('win:close', () => { try { if (win && !win.isDestroyed()) win.close(); } catch (e) { /* ignore */ } app.quit(); });
  ipcMain.handle('win:isMax', () => !!win?.isMaximized());
}

function buildMenu() {
  const tmpl = [
    { label: '文件', submenu: [
      { label: '新建项目', accelerator: 'CmdOrCtrl+N', click: () => { store.project = M.newProject({}); store.clearAssets(); broadcastState(); send('assets', { assets: [] }); } },
      { label: '打开项目…', accelerator: 'CmdOrCtrl+O', click: async () => { const r = await dialog.showOpenDialog(win, { filters: [{ name: 'YGCut', extensions: ['ygcut.json', 'json'] }], properties: ['openFile'] }); if (!r.canceled) { store.load(r.filePaths[0]); broadcastState(); } } },
      { label: '保存项目', accelerator: 'CmdOrCtrl+S', click: () => store.save() },
      { type: 'separator' },
      { label: '导入素材…', accelerator: 'CmdOrCtrl+I', click: async () => { const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'] }); for (const f of r.filePaths || []) { try { await store.registerAsset(f, ff.probe); } catch (e) { /* ignore */ } } send('assets', { assets: store.assetList() }); } },
      { label: '导出…', accelerator: 'CmdOrCtrl+E', click: () => send('ui:export', {}) },
      { type: 'separator' },
      { role: 'quit', label: '退出' },
    ] },
    { label: '编辑', submenu: [
      { label: '撤销', accelerator: 'CmdOrCtrl+Z', click: () => { store.undo(); broadcastState(); } },
      { label: '重做', accelerator: 'CmdOrCtrl+Y', click: () => { store.redo(); broadcastState(); } },
      { type: 'separator' },
      { label: '在播放头分割', accelerator: 'CmdOrCtrl+K', click: () => { store.splitAllAt([store.playhead]); broadcastState(); } },
      { label: '删除选中', accelerator: 'Delete', click: () => { for (const id of store.selection.clips) { try { store.removeClip(id); } catch (e) { /* ignore */ } } broadcastState(); } },
      { type: 'separator' },
      { role: 'selectAll' },
    ] },
    { label: '视图', submenu: [
      { role: 'reload', label: '重新加载界面' },
      { role: 'toggleDevTools', label: '开发者工具' },
      { role: 'togglefullscreen', label: '全屏' },
    ] },
    { label: 'AI 控制', submenu: [
      { label: '复制 RPC 连接信息', click: () => { clipboard.writeText(JSON.stringify({ app: 'YGCut', tcp: `127.0.0.1:${hub?.bound.tcp || AI_PORT}`, http: `http://127.0.0.1:${hub?.bound.http || AI_PORT + 1}`, tools: registry?.count() || 0 }, null, 2)); } },
      { label: '打开控制协议文档', click: async () => { const p = path.join(app.getAppPath(), 'docs', 'AI-CONTROL.md'); if (fs.existsSync(p)) shell.openPath(p); else dialog.showMessageBox(win, { message: hub.helpText() }); } },
    ] },
    { label: '帮助', submenu: [{ role: 'about', label: '关于 YGCut' }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(tmpl));
}

/* ------------------------------------------------------------------ *
 *  bootstrap
 * ------------------------------------------------------------------ */
const STDIO = process.argv.includes('--stdio') || process.env.YGCUT_STDIO === '1';

app.whenReady().then(async () => {
  if (process.platform === 'win32') { try { app.setAppUserModelId('com.yg.editor'); } catch (e) { /* ignore */ } }
  registry = buildRegistry({ store, ff, engine: { transports: () => (hub ? hub.transports() : {}) }, proxy });
  store.proxyHook = {
    needsProxy: (info) => proxy.needsProxy(info),
    resolve: (file) => proxy.resolveProxy(file),
    ensure: (info) => proxy.ensureProxy(info.path, ff, { sourceDuration: info.duration, height: proxyHeightFor(info), fps: 25, ff }),
  };
  hub = new RpcHub({ registry, store, port: AI_PORT });
  hub.on('error', (e) => send('ai:error', e));
  hub.on('listening', (e) => send('ai:listening', e));

  wireIpc();
  buildMenu();

  if (!STDIO) {
    createWindow();
    // try the requested port, then scan forward
    let srv = await hub.startTcp(AI_PORT);
    if (!srv) for (let p = AI_PORT + 1; p < AI_PORT + 24 && !srv; p += 1) srv = await hub.startTcp(p);
    await hub.startHttp((hub.bound.tcp || AI_PORT) + 1);
  } else {
    hub.startStdio();
  }

  // restore last session automatically so an AI harness can attach to a known state
  try {
    const last = path.join(appDirs().base, 'session.json');
    if (fs.existsSync(last)) {
      const j = JSON.parse(fs.readFileSync(last, 'utf8'));
      if (j.project) { store.project = M.normalize(j.project); store.playhead = j.playhead || 0; }
      if (Array.isArray(j.assets)) store.setAssets(j.assets);
      if (j.rate) store.rate = Math.min(4, Math.max(0.1, Number(j.rate) || 1));
      store.applyAudioFlags();
    }
  } catch (e) { /* ignore */ }
  broadcastState();
  send('assets', { assets: store.assetList() });

  const persist = () => {
    try {
      fs.writeFileSync(path.join(appDirs().base, 'session.json'), JSON.stringify({ project: store.project, assets: store.assetList(), playhead: store.playhead, rate: store.rate, savedAt: Date.now() }));
    } catch (e) { /* ignore */ }
  };
  let timer = null;
  store.on('change', () => {
    broadcastState();
    if (timer) clearTimeout(timer);
    timer = setTimeout(persist, 1200);
  });
  store.on('transport', (t) => send('transport', t));
  store.on('selection', (s) => send('selection', s));
  store.on('assets', (a) => send('assets', a));
  store.on('export', (e) => send('export', e));
  store.on('view', (v) => send('view', v));

  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

let quitting = false;
app.on('window-all-closed', () => {
  if (STDIO) return;
  quitting = true;
  app.quit();
});
app.on('before-quit', () => {
  quitting = true;
  try { hub?.closeAll(); } catch (e) { /* ignore */ }
});
// last-resort guarantee: nothing may keep the process resident after quit
app.on('will-quit', () => {
  try { hub?.closeAll(); } catch (e) { /* ignore */ }
  setTimeout(() => { try { app.exit(0); } catch (e) { process.exit(0); } }, 1200).unref();
});
process.on('uncaughtException', (e) => { try { process.stderr.write(`[YGCut] uncaught: ${e && e.stack ? e.stack : e}\n`); } catch (err) { /* ignore */ } });
