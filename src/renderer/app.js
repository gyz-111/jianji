/* app bootstrap: state sync, tabs, toolbar, export modal */
'use strict';

let exportJob = null;
let exportTimer = null;

function refresh() {
  return window.yg.getState().then((r) => {
    if (!r.ok) return;
    S.state = r.result;
    S.fps = r.result.fps;
    S.rate = r.result.rate || 1;
    S.sel = new Set((r.result.selection && r.result.selection.clips) || []);
    applySelectionFromState();
    syncMasterSlider();
    syncSavedBadge(r.result);
    applyStageAspect();
    drawAll();
    renderInspector();
    renderPreviewLayers();
  }).catch(() => { /* ignore */ });
}
window.refresh = refresh;
function applySelectionFromState() { /* selection is mirrored into S.sel already */ }
function syncMasterSlider() {
  const v = $('#masterVol'); if (v && S.state) v.value = String(S.state.masterVolume == null ? 1 : S.state.masterVolume);
}
function syncSavedBadge(st) {
  if (!st) return;
  if (S.savedRevision == null) S.savedRevision = st.revision;
  const d = $('#dirtyDot'); if (d) d.classList.toggle('on', st.revision !== S.savedRevision);
}
function markSaved() {
  if (S.state) S.savedRevision = S.state.revision;
  const d = $('#dirtyDot'); if (d) d.classList.remove('on');
}
window.markSaved = markSaved;

function bindTabs() {
  for (const group of ['#leftTabs', '#rightTabs']) {
    $$(group + ' .tab').forEach((tab) => tab.addEventListener('click', () => {
      $$(group + ' .tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      const pane = tab.closest('.panel').querySelectorAll('.tabpane');
      pane.forEach((p) => p.classList.remove('active'));
      const target = $(`#pane-${tab.dataset.tab}`);
      if (target) target.classList.add('active');
    }));
  }
}

function bindToolbar() {
  $('#tbActions').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    const a = b.dataset.act;
    if (a === 'undo') await window.yg.undo(), refresh();
    else if (a === 'redo') await window.yg.redo(), refresh();
    else if (a === 'split') splitAtPlayhead();
    else if (a === 'del') deleteSelected();
    else if (a === 'import') doImport();
    else if (a === 'export') openExport();
  });
  // the top-bar import button is handled by the #tbActions delegate above;
  // bind the left-panel "+" exactly once so the picker never opens twice
  const panelImport = $('#panelLeft .panel-head .icon-btn');
  if (panelImport && panelImport.dataset.bound !== '1') { panelImport.addEventListener('click', doImport); panelImport.dataset.bound = '1'; }
  document.querySelectorAll('.transport [data-tp]').forEach((b) => b.addEventListener('click', async () => {
    const k = b.dataset.tp;
    if (k === 'play') togglePlay();
    else if (k === 'start') seek(0);
    else if (k === 'end') seek(S.state.duration || 0);
    else if (k === 'split') splitAtPlayhead();
    else if (k === 'marker') { await api('marker.add', { time: S.playhead, label: '' }); refresh(); }
    else if (k === 'prev' || k === 'next') {
      const ms = (S.state.markers || []).map((m) => m.time).sort((a, b) => a - b);
      const v = k === 'prev' ? [...ms].reverse().find((x) => x < S.playhead - 0.02) : ms.find((x) => x > S.playhead + 0.02);
      if (v != null) seek(v);
    }
  }));
  $('#projName').addEventListener('change', async (e) => { await api('settings.set', { name: e.target.value }); });
  document.querySelectorAll('[data-win]').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.win === 'min') window.yg.winMin();
    else if (b.dataset.win === 'max') window.yg.winMax();
    else window.yg.winClose();
  }));
  document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => $('#' + b.dataset.close).classList.remove('on')));
  const sn = document.querySelector('[data-act=snip]');
  if (sn) sn.addEventListener('click', () => { S.snap = !S.snap; $('#snapState').textContent = S.snap ? '开' : '关'; sn.style.opacity = S.snap ? 1 : 0.6; });
  $$('.zoomer [data-zoom]').forEach((b) => b.addEventListener('click', () => {
    S.zoom = clamp(S.zoom * (b.dataset.zoom === 'in' ? 1.35 : 0.74), 10, 400);
    $('#zoomRange').value = String(Math.round(S.zoom)); drawAll();
  }));
}

function bindExport() {
  $('#exSuggest').addEventListener('click', async () => {
    const prof = $('#exProfile').value;
    const ext = { mp3: 'mp3', wav: 'wav', 'gif-preview': 'gif', 'webm-vp9': 'webm' }[prof] || 'mp4';
    let dir = '';
    try { const info = await window.yg.appInfo(); if (info && info.ok && info.result.desktop) dir = info.result.desktop; } catch (e) { /* ignore */ }
    if (!dir) dir = 'C:\\Users\\Public\\Desktop';
    $('#exOutput').value = `${dir}\\${(S.state.name || 'export').replace(/[^\w\u4e00-\u9fa5-]/g, '_')}.${ext}`;
  });
  $('#exStart').addEventListener('click', startExport);
  $('#exCancel').addEventListener('click', async () => { if (exportJob) await window.yg.exportCancel(exportJob); setProg(0, '已取消'); });
  window.yg.onUiExport(() => openExport());
  window.yg.onExport((e) => {
    if (!e) return;
    if (e.status === 'done') { setProg(1, '完成'); toast('导出完成', `${e.output}  (${(e.bytes / 1048576).toFixed(1)} MB)`, 'ok', 6000); $('#stExport').textContent = '已导出 ' + (e.output || '').split('\\').pop(); if (exportTimer) clearInterval(exportTimer); }
    else if (e.status === 'failed') { setProg(0, '失败'); toast('导出失败', (e.error || '') + ' ' + (e.tail || '').slice(0, 260), 'bad', 9000); $('#exLog').style.display = 'block'; $('#exLog').textContent = e.tail || e.error; }
    exportJob = e.id || exportJob;
  });
}
async function startExport() {
  const args = {
    profile: $('#exProfile').value,
    output: $('#exOutput').value.trim() || undefined,
    width: Number($('#exW').value) || undefined,
    height: Number($('#exH').value) || undefined,
    fps: Number($('#exFps').value) || undefined,
  };
  $('#exProgWrap').style.display = 'block'; $('#exLog').style.display = 'none';
  setProg(0.01, '启动渲染…');
  const r = await window.yg.exportStart(args);
  if (!r.ok || !r.result || r.result.cancelled) { setProg(0, '已取消'); return; }
  exportJob = r.result.jobId;
  $('#stExport').textContent = '渲染中…';
  if (exportTimer) clearInterval(exportTimer);
  exportTimer = setInterval(async () => {
    const s = await window.yg.exportStatus(exportJob);
    if (!s || !s.ok) return;
    const j = s.result;
    setProg(j.progress || 0, j.status);
    if (j.status !== 'running') { clearInterval(exportTimer); exportTimer = null; $('#stExport').textContent = ''; }
  }, 900);
}
function setProg(p, label) {
  $('#exFill').style.width = Math.round(p * 100) + '%';
  $('#exPct').textContent = Math.round(p * 100) + '%' + (label && label !== 'running' ? ' · ' + label : '');
}

async function checkFfmpeg() {
  const info = await window.yg.appInfo();
  if (!info.ok) return;
  const f = info.result.ffmpeg;
  const ok = f.ffmpeg && f.ffmpeg !== 'ffmpeg';
  $('#stFfmpeg').textContent = `ffmpeg: ${ok ? '内置 ' + (f.ffmpeg.split('\\').pop()) : '使用系统 PATH'} · 字体: ${info.result.fonts ? info.result.fonts.split('\\').pop() : '系统'}`;
  $('#stFfmpeg').style.color = ok ? 'var(--ok)' : 'var(--warn)';
  $('#stStatus').textContent = `Electron ${info.result.electron} · Node ${info.result.node}`;
}

async function boot() {
  bindTabs(); bindToolbar(); bindExport(); installShortcuts();
  initPreview(); initTimeline(); startClock();
  await refresh();
  renderAssets(); renderLibraries(); initAiPanel(); checkFfmpeg();

  window.yg.onState((st) => {
    const sameDur = S.state && Math.abs((S.state.duration || 0) - (st.duration || 0)) < 0.001 && S.state.revision === st.revision;
    S.state = st; S.fps = st.fps; S.rate = st.rate || 1;
    S.sel = new Set((st.selection && st.selection.clips) || []);
    syncMasterSlider(); syncSavedBadge(st);
    applyStageAspect(); drawAll(); renderInspector(); renderPreviewLayers();
  });
  window.yg.onAssets(({ assets }) => { S.assets = assets || []; renderAssets(); });
  window.yg.onTransport((t) => {
    if (!t) return;
    if (t.rate != null) S.rate = t.rate;
    if (typeof t.playhead === 'number' && !S.playing) { S.playhead = t.playhead; $('#tcNow').textContent = tc(S.playhead, S.fps); drawAll(); renderPreviewLayers(); }
  });
  window.yg.onSelection((s) => { if (s && s.clips) { S.sel = new Set(s.clips); scheduleDraw2(); } });
  // AI view.set: zoom / scroll / selection must actually move the GUI
  window.yg.onView((v) => {
    if (!v) return;
    if (typeof v.zoom === 'number') {
      S.zoom = clamp(v.zoom, 10, 400);
      const z = $('#zoomRange'); if (z) z.value = String(Math.round(S.zoom));
    }
    if (Array.isArray(v.select)) { S.sel = new Set(v.select); renderInspector(); }
    drawAll();
    if (v.scrollTo != null) {
      const sc = $('#tlScroll');
      if (sc) sc.scrollLeft = Math.max(0, tToX(Number(v.scrollTo) || 0) - sc.clientWidth * 0.3);
      drawAll();
    }
  });
  document.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable) return;
    if (e.key.toLowerCase() === 'g') { const g = $('#guides'); if (g) { g.classList.toggle('on'); toast('构图参考线', g.classList.contains('on') ? '已显示' : '已隐藏', '', 1400); } }
  });
  $('#exportModal').addEventListener('click', (e) => { if (e.target.id === 'exportModal') $('#exportModal').classList.remove('on'); });
  toast('YGCut 已启动', 'AI 控制端口正在监听 · 可在「AI 助手」里查看连接方式', 'ok', 4200);
}
function scheduleDraw2() { if (typeof drawAll === 'function') drawAll(); }
document.addEventListener('DOMContentLoaded', boot);
