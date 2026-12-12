/* YGCut renderer — shared state + tiny DOM helpers */
'use strict';
const S = {
  state: null,          // store.stateSummary()
  assets: [],           // asset infos
  sel: new Set(),       // clip ids
  trackSel: new Set(),
  playhead: 0,
  playing: false,
  rate: 1,
  previewQuality: 0.5,
  savedRevision: null,
  zoom: 70,             // px per second
  snap: true,
  tlHeight: 264,
  fps: 30,
  project: null,        // full project json (fetched on demand)
  layers: [],           // resolved layers for preview
  thumbs: new Map(),    // assetPath -> frames[]
  waves: new Map(),
  exporting: null,
  logs: [],
};
window.S = S;

const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
window.$ = $; window.$$ = $$;

function el(tag, attrs, kids) {
  const n = document.createElement(tag);
  if (attrs) for (const k in attrs) {
    if (k === 'class') n.className = attrs[k];
    else if (k === 'html') n.innerHTML = attrs[k];
    else if (k === 'text') n.textContent = attrs[k];
    else if (k.startsWith('on') && typeof attrs[k] === 'function') n.addEventListener(k.slice(2), attrs[k]);
    else if (attrs[k] != null) n.setAttribute(k, attrs[k]);
  }
  if (kids) (Array.isArray(kids) ? kids : [kids]).forEach((c) => c && n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c));
  return n;
}
window.el = el;

function fmtT(sec) {
  sec = Math.max(0, Number(sec) || 0);
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60), d = Math.round((sec % 1) * 1000);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(d).padStart(3, '0')}`;
}
function tc(sec, fps) {
  fps = fps || S.fps || 30;
  const f = Math.max(0, Math.round(sec * fps));
  const ff = f % fps, s = Math.floor(f / fps);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}:${p(ff)}`;
}
function niceUnit(px) { return px >= 1000 ? (px / 1000).toFixed(px % 1000 ? 1 : 0) + 'k' : String(px); }
function clamp(v, a, b) { return Math.min(b, Math.max(a, v)); }
function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }
window.num = num;
window.fmtT = fmtT; window.tc = tc; window.niceUnit = niceUnit; window.clamp = clamp;

function toast(title, msg, kind, ms) {
  const t = el('div', { class: `toast ${kind || ''}` }, [
    el('div', {}, [el('b', { text: title }), msg ? el('small', { text: msg }) : null]),
  ]);
  $('#toasts').appendChild(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 260); }, ms || 3200);
}
window.toast = toast;

function logPush(method, okOrTxt, extra) {
  const ok = okOrTxt !== false;
  S.logs.push({ ts: Date.now(), method, ok, extra: extra || '' });
  if (S.logs.length > 300) S.logs.shift();
  if (typeof renderLog === 'function') renderLog();
}

async function api(name, args) {
  const r = await window.yg.aiInvoke(name, args || {});
  logPush(name, r.ok, r.ok ? '' : r.error);
  if (!r.ok) throw new Error(r.error || '调用失败');
  return r.result;
}
window.api = api;

/* keyboard shortcuts shared across modules */
function installShortcuts() {
  document.addEventListener('keydown', async (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    const typing = tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable;
    if (e.code === 'Space' && !typing) { e.preventDefault(); togglePlay(); return; }
    if (typing && !e.ctrlKey && !e.metaKey) return;
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && k === 'z' && !e.shiftKey) { e.preventDefault(); const r = await window.yg.undo(); if (r.ok && r.result && r.result.undone) toast('已撤销', r.result.label); return; }
    if ((e.ctrlKey || e.metaKey) && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); await window.yg.redo(); return; }
    if ((e.ctrlKey || e.metaKey) && k === 'k') { e.preventDefault(); splitAtPlayhead(); return; }
    if ((e.ctrlKey || e.metaKey) && k === 'i') { e.preventDefault(); doImport(); return; }
    if ((e.ctrlKey || e.metaKey) && k === 'e') { e.preventDefault(); openExport(); return; }
    if ((e.ctrlKey || e.metaKey) && k === 's') { e.preventDefault(); const r = await window.yg.saveProject(); if (r.ok) { if (typeof markSaved === 'function') markSaved(); toast('已保存', r.result && r.result.path); } return; }
    if (k === 'delete' || k === 'backspace') { if (S.sel.size) { e.preventDefault(); deleteSelected(); } return; }
    if (k === 'm' && !typing) { await api('marker.add', { time: S.playhead }); toast('标记已添加', fmtT(S.playhead)); return; }
    if (k === 'arrowleft' && !typing) { e.preventDefault(); seek(S.playhead - (e.shiftKey ? 1 : 1 / (S.fps || 30))); return; }
    if (k === 'arrowright' && !typing) { e.preventDefault(); seek(S.playhead + (e.shiftKey ? 1 : 1 / (S.fps || 30))); return; }
    if (k === 'home') { seek(0); return; }
    if (k === 'end') { seek(S.state ? S.state.duration : 0); return; }
  });
}
window.installShortcuts = installShortcuts;
window.__logPush = logPush;
