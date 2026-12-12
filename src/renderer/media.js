/* media pool: assets, effects library, transitions library */
'use strict';

const KIND_ICON = { video: '▶', audio: '♪', image: '▣', text: 'T', sticker: '✦' };

function renderAssets() {
  const grid = $('#assetGrid'); if (!grid) return;
  const q = ($('#mediaSearch') ? $('#mediaSearch').value : '').toLowerCase();
  const kf = $('#mediaFilter') ? $('#mediaFilter').value : '';
  const list = S.assets.filter((a) =>
    (!q || String(a.name).toLowerCase().includes(q) || String(a.path).toLowerCase().includes(q)) &&
    (!kf || a.kind === kf));
  $('#mediaEmpty').style.display = list.length ? 'none' : 'block';
  grid.innerHTML = '';
  for (const a of list) {
    const thumb = S.thumbs.get(a.path);
    const proxyBadge = (() => {
      if (a.kind !== 'video' || !a.needsProxy) return null;
      const st = a.proxyStatus || 'none';
      const cls = st === 'ready' ? 'ok' : st === 'failed' ? 'bad' : st === 'none' ? 'bad' : 'busy';
      const label = st === 'ready' ? '✓ 代理' : st === 'failed' ? '解码✗' : '转码中';
      return el('span', { class: `a-badge ${cls}`, text: label });
    })();
    const card = el('div', {
      class: `asset ${a.kind}${thumb && thumb.frames && thumb.frames[0] ? '' : ' no-thumb'}`,
      draggable: 'true',
      title: `${a.name}\n${a.kind} · ${a.width}x${a.height}${a.videoCodec ? ' · ' + a.videoCodec : ''}${a.duration ? ' · ' + fmtT(a.duration) : ''}\n${a.path}${a.needsProxy ? '\n预览代理: ' + (a.proxyStatus === 'ready' ? '已就绪' : a.proxyStatus) : ''}`,
      ondragstart: (ev) => { ev.dataTransfer.setData('text/ygcut-asset', a.path); ev.dataTransfer.effectAllowed = 'copy'; },
      ondblclick: () => { if (assetClickTimer) { clearTimeout(assetClickTimer); assetClickTimer = null; } addAssetToTimeline(a); },
      onclick: (ev) => { if (ev.detail === 1) { if (assetClickTimer) clearTimeout(assetClickTimer); assetClickTimer = setTimeout(() => { assetClickTimer = null; previewAsset(a); }, 200); } },
    }, [
      thumb && thumb.frames && thumb.frames[0]
        ? el('img', { src: thumb.frames[0], alt: a.name })
        : a.kind === 'audio'
          ? el('div', { class: 'thumb-ph' }, el('span', { text: '♪', style: 'font-size:26px;color:#4cc9f0' }))
          : el('div', { class: 'thumb-ph' }),
      el('span', { class: 'a-kind', text: a.kind === 'image' ? 'IMG' : a.kind === 'audio' ? 'AUD' : 'VID' }),
      proxyBadge,
      el('div', { class: 'a-meta' }, [el('span', { class: 'a-name', text: a.name }), el('span', { class: 'a-dur', text: a.duration ? fmtT(a.duration) : a.kind === 'image' ? 'STILL' : '—' })]),
    ]);
    grid.appendChild(card);
    if (!S.thumbs.has(a.path)) loadThumb(a);
  }
}
window.renderAssets = renderAssets;

/* Thumbnail loading runs as a small bounded pool instead of one serial chain,
   so a slow 4K/HEVC file cannot stall every other card. */
const THUMB_CONCURRENCY = 2;
let thumbActive = 0;
const thumbWait = [];

function loadThumb(a) {
  if (S.thumbs.has(a.path)) return Promise.resolve();
  S.thumbs.set(a.path, { pending: true, frames: [], count: 0 });
  return new Promise((resolve) => {
    thumbWait.push({ a, resolve });
    pumpThumbs();
  });
}

function pumpThumbs() {
  while (thumbActive < THUMB_CONCURRENCY && thumbWait.length) {
    const job = thumbWait.shift();
    thumbActive += 1;
    (async () => {
      const a = job.a;
      const count = a.kind === 'image' ? 1 : (a.height > 1080 ? 12 : 18);
      // give the asset list a fast placeholder before the real work starts
      try {
        const r = await window.yg.thumbs({ file: a.path, count, width: a.height > 1080 ? 120 : 180 });
        if (r && r.ok && r.result) S.thumbs.set(a.path, r.result);
        else S.thumbs.set(a.path, { frames: [], count: 0 });
      } catch (e) { S.thumbs.set(a.path, { frames: [], count: 0 }); }
      thumbActive -= 1;
      job.resolve();
      renderAssets();
      pumpThumbs();
    })();
  }
}
async function loadWave(a) {
  if (S.waves.has(a.path)) return S.waves.get(a.path);
  try { const r = await window.yg.wave({ file: a.path }); if (r && r.ok && r.result.available) S.waves.set(a.path, r.result.dataUrl); } catch (e) { /* ignore */ }
  return S.waves.get(a.path);
}
window.loadWave = loadWave;

let assetPrevNode = null;
let assetPrevLabel = null;
let assetClickTimer = null;

/** single click = source monitor preview inside the stage (double click adds to timeline) */
function previewAsset(a) {
  if (!a) return;
  if (assetPrevNode && assetPrevNode.dataset.path === a.path) { clearAssetPreview(); return; }
  clearAssetPreview();
  const st = $('#stage'); if (!st || !a.path) return;
  const url = 'file:///' + String(a.path).replace(/\\/g, '/');
  let node;
  if (a.kind === 'image') {
    node = el('img', { class: 'asset-preview', src: url, alt: a.name, draggable: 'false' });
  } else {
    node = el(a.kind === 'audio' ? 'audio' : 'video', { class: 'asset-preview', src: url, controls: 'controls' });
    node.autoplay = true;
    setTimeout(() => { try { node.play().catch(() => { /* ignore */ }); } catch (e) { /* ignore */ } }, 40);
  }
  node.id = 'assetPreview';
  node.dataset.path = a.path;
  st.appendChild(node);
  assetPrevNode = node;
  assetPrevLabel = el('div', { class: 'asset-preview-label', text: `素材预览 · ${a.name}`, onclick: clearAssetPreview });
  st.appendChild(assetPrevLabel);
  $('#stageEmpty').style.display = 'none';
}
function clearAssetPreview() {
  if (assetPrevNode) {
    try { if (assetPrevNode.pause) assetPrevNode.pause(); } catch (e) { /* ignore */ }
    assetPrevNode.remove(); assetPrevNode = null;
  }
  if (assetPrevLabel) { assetPrevLabel.remove(); assetPrevLabel = null; }
  if ($('#stageEmpty') && S.state && !(S.state.tracks || []).some((t) => t.clips.some((c) => c.start <= S.playhead && S.playhead < c.start + c.duration))) {
    $('#stageEmpty').style.display = 'grid';
  }
}
window.previewAsset = previewAsset;
window.clearAssetPreview = clearAssetPreview;

async function addAssetToTimeline(a) {
  clearAssetPreview();
  const trackKind = a.kind === 'audio' ? 'audio' : 'video';
  let t = (S.state.tracks || []).find((x) => x.kind === trackKind && !x.locked);
  if (!t) { const r = await window.yg.addTrack({ kind: trackKind }); t = r.result; }
  const c = await window.yg.addClip({
    source: a.path, kind: a.kind === 'image' ? 'image' : a.kind, track: t.id, append: true,
    duration: a.kind === 'image' ? 3 : undefined, name: a.name,
  });
  if (c.ok) { S.sel = new Set([c.result.id]); toast('已加入时间线', `${a.name} → ${t.name}`); refresh(); }
  else toast('添加失败', c.error, 'bad');
}
window.addAssetToTimeline = addAssetToTimeline;

async function doImport() {
  const r = await window.yg.pickMedia();
  if (!r.ok || r.result.cancelled) return;
  const n = (r.result.imported || []).length;
  if (n) toast('导入完成', `${n} 个素材已加入素材库`, 'ok');
  if ((r.result.errors || []).length) toast('部分失败', r.result.errors.map((e) => e.error).join('; '), 'warn', 5000);
  refresh();
}
window.doImport = doImport;

/* ---------- fx / transition libraries ---------- */
const FX_META = {
  brightness: ['亮度', 'amount -1..1'], contrast: ['对比度', 'amount -1..1'], saturation: ['饱和度', 'amount -1..1'],
  exposure: ['曝光', 'amount'], gamma: ['伽马', 'amount'], temperature: ['色温', 'amount -100..100'],
  sharpen: ['锐化', 'amount'], blur: ['模糊', 'radius'], grayscale: ['黑白', ''], sepia: ['复古', ''],
  invert: ['反色', ''], vignette: ['暗角', 'angle'], noise: ['噪点', 'amount'], mirror: ['镜像', 'axis'],
  glow: ['柔光', ''], posterize: ['色阶', ''], chroma: ['色度键', ''],
  stabilize: ['防抖', 'strength'], noiseReduce: ['降噪', 'nr'],
};
const TR_META = {
  fade: '交叉溶解', dissolve: '消散', wipeleft: '左擦除', wiperight: '右擦除', wipeup: '上擦除', wipedown: '下擦除',
  slideleft: '左滑', slideright: '右滑', smoothleft: '平滑左', smoothright: '平滑右', circleopen: '圆形展开',
  circleclose: '圆形收拢', radial: '径向', pixelize: '像素化', hlslice: '色相切片',
};
const KIND_COLOR = { video: '#6c5cff', image: '#4cc9f0', text: '#f72585', audio: '#2dd4a7', sticker: '#ffd166' };
window.FX_META = FX_META; window.TR_META = TR_META; window.KIND_COLOR = KIND_COLOR;

async function renderLibraries() {
  const fxBox = $('#fxList'); const trBox = $('#transList');
  if (fxBox && !fxBox.dataset.done) {
    let data = { effects: Object.keys(FX_META).map((k) => ({ type: k, defaults: {} })) };
    try { const r = await api('effect.list', {}); if (r && r.effects) data = r; } catch (e) { /* fallback */ }
    fxBox.innerHTML = '';
    for (const f of data.effects) {
      const [cn, hint] = FX_META[f.type] || [f.type, ''];
      fxBox.appendChild(el('div', {
        class: 'fx-item', draggable: 'true', title: JSON.stringify(f.defaults || {}),
        ondragstart: (ev) => ev.dataTransfer.setData('text/ygcut-effect', f.type),
        onclick: () => applyFxToSelection(f.type),
      }, [
        el('div', { class: 'fx-ic', text: (cn || '?').slice(0, 1) }),
        el('div', {}, [el('b', { text: cn }), el('small', { text: hint || f.type })]),
      ]));
    }
    fxBox.dataset.done = '1';
  }
  if (trBox && !trBox.dataset.done) {
    let list = Object.keys(TR_META);
    try { const r = await api('effect.list', {}); if (r && r.transitions) list = r.transitions; } catch (e) { /* fallback */ }
    trBox.innerHTML = '';
    for (const t of list) {
      trBox.appendChild(el('div', {
        class: 'fx-item', draggable: 'true',
        ondragstart: (ev) => ev.dataTransfer.setData('text/ygcut-transition', t),
        onclick: () => applyTransitionToSelection(t),
      }, [
        el('div', { class: 'fx-ic', text: '⇄', style: 'background:linear-gradient(150deg,#f72585,#ffd166)' }),
        el('div', {}, [el('b', { text: TR_META[t] || t }), el('small', { text: t })]),
      ]));
    }
    trBox.dataset.done = '1';
  }
}
window.renderLibraries = renderLibraries;

async function applyFxToSelection(type) {
  const ids = Array.from(S.sel);
  if (!ids.length) return toast('先选中片段', '点击时间轴上的片段，或让它作用于全部', 'warn');
  await api('effect.apply', { clip: ids, type, params: {} });
  toast('特效已应用', `${FX_META[type] ? FX_META[type][0] : type} → ${ids.length} 个片段`, 'ok');
  refresh();
}
async function applyTransitionToSelection(type) {
  const ids = Array.from(S.sel);
  if (!ids.length) return toast('先选中片段', '', 'warn');
  await api('transition.add', { clip: ids, type, duration: 0.6 });
  toast('转场已添加', `${TR_META[type] || type} → ${ids.length} 个片段`, 'ok');
  refresh();
}
window.applyFxToSelection = applyFxToSelection;
window.applyTransitionToSelection = applyTransitionToSelection;
