/* live preview compositor: real <video>/<img> layers, synced to the playhead */
'use strict';

let stack, stage, stageBg;
let els = new Map();      // clipId -> {node, kind, clip}
let clock = { raf: 0, last: 0, t: 0 };
let quality = 0.5;
/* source path -> ready proxy path, resolved live from disk by the backend.
   Renderer-side so a proxy found after a layer already errored swaps instantly. */
const proxyOf = new Map();
/* sources whose proxy build is already in flight, so we never spawn duplicates */
const proxyPending = new Set();

function initPreview() {
  stack = $('#layers'); stage = $('#stage'); stageBg = $('#stageBg');
  $('#previewQuality').addEventListener('change', (e) => {
    quality = Number(e.target.value) || 1;
    S.previewQuality = quality;
    if (quality >= 0.99) {
      for (const [, rec] of [...els]) {
        if (rec.kind === 'video' && rec.clip.source && !rec.clip.needsProxy && rec.srcUsed !== rec.clip.source) swapToOriginal(rec.clip.source);
      }
    } else {
      for (const [, rec] of [...els]) {
        if (rec.kind === 'video' && rec.clip.source) requestProxyFor(rec.clip, rec.node, { height: qualityHeight() });
      }
    }
  });
  $('#masterVol').addEventListener('input', (e) => { setMasterGain(Number(e.target.value)); });
  new ResizeObserver(() => { applyStageAspect(); }).observe($('.preview-wrap'));
  applyStageAspect();
}
window.initPreview = initPreview;

/** target proxy height for the current preview-quality setting */
function qualityHeight() {
  const H = (S.state && S.state.height) || 1080;
  return Math.max(240, Math.round(H * (quality || 1)));
}

function applyStageAspect() {
  if (!stage || !S.state) return;
  const W = S.state.width || 1920; const H = S.state.height || 1080;
  stage.style.aspectRatio = `${W} / ${H}`;
  stageBg.style.background = S.state.background || '#000';
  const wrap = stage.parentElement;
  const availW = Math.max(80, wrap.clientWidth - 32);
  const availH = Math.max(60, wrap.clientHeight - 32);
  const scale = Math.min(availW / W, availH / H);
  stage.style.width = Math.round(W * scale) + 'px';
  stage.style.height = Math.round(H * scale) + 'px';
  stage.style.maxWidth = 'none'; stage.style.maxHeight = 'none';
}
window.applyStageAspect = applyStageAspect;

/* ---- layer model ---- */
function clipsUnder(state, t) {
  const out = [];
  for (const tr of state.tracks || []) {
    if (tr.kind === 'video' && tr.hidden) continue;
    for (const c of tr.clips) if (c.start <= t && t < c.start + c.duration) out.push({ c, tr });
  }
  out.sort((a, b) => (a.tr.index || 0) - (b.tr.index || 0));
  return out;
}

async function renderPreviewLayers(force) {
  if (!stack || !S.state) return;
  const t = S.playhead;
  const list = clipsUnder(S.state, t);
  const keep = new Set(list.map((x) => x.c.id));

  // drop layers no longer needed
  for (const [id, rec] of els) {
    if (!keep.has(id)) {
      if (rec.node.tagName === 'VIDEO' || rec.node.tagName === 'AUDIO') { try { rec.node.pause(); rec.node.removeAttribute('src'); rec.node.load(); } catch (e) { /* ignore */ } }
      rec.node.remove(); els.delete(id);
    }
  }
  if (!list.length) { if (!document.getElementById('assetPreview')) $('#stageEmpty').style.display = 'grid'; paintInfo(); return; }
  $('#stageEmpty').style.display = 'none';

  for (const { c, tr } of list) {
    let rec = els.get(c.id);
    if (!rec) rec = createLayer(c);
    if (!rec) continue;
    if (rec.kind !== 'audio') positionLayer(rec, c, tr, t);
    stack.appendChild(rec.node); // re-append keeps z-order = track order
  }
  syncAudio(t);
  paintInfo();
}
window.renderPreviewLayers = renderPreviewLayers;

function mediaUrl(p) { return 'file:///' + String(p).replace(/\\/g, '/'); }

/** best known playable source for a video clip: clip.previewSource, disk proxy, or the original */
function playableSrcFor(c) {
  if (!c || c.kind !== 'video') return c ? c.source : null;
  const cached = c.source ? proxyOf.get(c.source) : null;
  if (cached) return cached;
  if (c.previewSource && c.previewSource !== c.source) return c.previewSource;
  return c.source;
}

function createLayer(c) {
  let node;
  if (c.kind === 'text') {
    node = el('div', { class: 'layer txt' });
  } else if (c.kind === 'image' || c.kind === 'sticker') {
    if (!c.source) {
      // solid colour card (intro background): no file to load
      node = el('div', { class: 'layer img' });
      node.style.background = c.color || '#000000';
    } else {
      node = el('img', { class: 'layer img', alt: '', draggable: 'false' });
      node.src = mediaUrl(c.source);
      node.addEventListener('error', () => markLayerBroken(c, node, '图片无法加载'));
    }
  } else if (c.kind === 'audio') {
    if (!c.source) return null;
    node = el('audio', { class: 'layer audio-el', preload: 'auto' });
    node.style.display = 'none';
    node.addEventListener('error', () => markLayerBroken(c, node, '音频无法播放'));
    node.src = mediaUrl(c.source);
    node.load();
  } else if (c.kind === 'video') {
    if (!c.source) return null;
    // previewSource is a proxy when the original codec cannot be decoded live
    const url = playableSrcFor(c);
    node = el('video', {
      class: 'layer video-el', muted: 'muted', playsinline: 'playsinline',
      preload: 'auto', draggable: 'false', disablepictureinpicture: 'true',
    });
    node.volume = 0;
    node.addEventListener('loadedmetadata', () => {
      const r = els.get(c.id); if (r) positionLayer(r, r.clip, r.tr, S.playhead);
      clearLayerBroken(c, node);
    });
    node.addEventListener('error', () => onVideoError(c, node));
    node.src = mediaUrl(url);
    node.load();
  } else return null;
  const rec = { node, clip: c, tr: null, kind: c.kind, srcUsed: c.kind === 'video' ? playableSrcFor(c) : (c.source || null) };
  els.set(c.id, rec);
  return rec;
}

/* ---- 自愈式错误处理 ---- */

/** Called when a <video> fires error: never leave the layer invisible. */
function onVideoError(c, node) {
  const code = node.error ? node.error.code : 0;
  const msg = node.error ? String(node.error.message || '') : '';
  /* A decode failure on a known-good proxy file means the element is still
     holding a handle to a deleted/replaced file, not that the codec is bad.
     One hard reload of the same URL fixes it and costs nothing. */
  const suspectStaleHandle = code === 3 || /PIPELINE_ERROR_DECODE|Failed to send audio packet/i.test(msg);
  if (suspectStaleHandle) {
    const already = node.dataset.reloadTried === '1';
    const target = playableSrcFor(c) || c.source;
    if (!already && target) {
      node.dataset.reloadTried = '1';
      showLayerNotice(c, node, '重建解码管道…');
      hardReload(node, target, c);
      return;
    }
    if (node.dataset.reloadTried === '1' && target) {
      /* second failure on the same URL: the file itself is unusable now */
      node.dataset.reloadTried = '';
      showLayerNotice(c, node, '预览文件失效，重新生成代理…');
      if (c.source) { proxyOf.delete(c.source); proxyPending.delete(c.source); }
      requestProxyFor(c, node);
      return;
    }
  }
  const notSupported = code === 4 || /DECODER_ERROR|NOT_SUPPORTED/i.test(msg);
  if (!notSupported) {
    if (code === 2) { markLayerBroken(c, node, '读取失败（文件被移动？）'); return; }
    markLayerBroken(c, node, msg || '播放失败');
    return;
  }
  /* the codec is undecodable here — but a proxy may already exist on disk, so
     look before spending a transcode. This is the common path for a restored
     project whose proxy was built in an earlier session. */
  requestProxyFor(c, node);
}

async function requestProxyFor(c, node, opts) {
  const key = c.source;
  if (!key) { markLayerBroken(c, node, '缺少素材'); return; }
  if (proxyPending.has(key)) return;
  proxyPending.add(key);
  showLayerNotice(c, node, '正在准备预览代理…');
  try {
    /* 1) is there already a finished proxy on disk? */
    const st0 = await window.yg.aiInvoke('proxy.status', { file: key });
    const row0 = st0 && st0.ok && st0.result && st0.result.items ? st0.result.items[0] : null;
    if (row0 && row0.ready && row0.proxy) {
      swapToProxy(key, row0.proxy);
      proxyPending.delete(key);
      return;
    }
    /* 2) build it (the tool waits for the final state) */
    showLayerNotice(c, node, '正在生成预览代理… 0%');
    const req = { file: key, wait: false };
    if (opts && opts.height) req.height = opts.height;
    const built = await window.yg.aiInvoke('proxy.build', req);
    if (!(built && built.ok)) {
      showLayerNotice(c, node, '代理生成失败：' + String((built && built.error) || '').slice(0, 60));
      proxyPending.delete(key);
      await refresh();
      return;
    }
    /* 3) poll until the proxy is complete, then hot-swap every layer using it */
    for (let i = 0; i < 300; i += 1) {
      await new Promise((res) => setTimeout(res, 1000));
      const st = await window.yg.aiInvoke('proxy.status', { file: key });
      const row = st && st.ok && st.result && st.result.items ? st.result.items[0] : null;
      if (!row) break;
      if (row.ready && row.proxy) {
        swapToProxy(key, row.proxy);
        proxyPending.delete(key);
        await refresh();
        return;
      }
      if (row.status === 'failed') {
        showLayerNotice(c, node, '代理生成失败：' + String(row.error || '').slice(0, 80));
        break;
      }
      showLayerNotice(c, node, `正在生成预览代理… ${Math.round((row.progress || 0) * 100)}%`);
    }
  } catch (e) { showLayerNotice(c, node, '代理生成失败'); }
  proxyPending.delete(key);
  await refresh();
}

function swapToProxy(sourcePath, proxyPath) {
  if (!proxyPath) return;
  proxyOf.set(sourcePath, proxyPath);
  let hit = 0;
  for (const [, rec] of els) {
    if (!rec.clip || rec.clip.source !== sourcePath || rec.node.tagName !== 'VIDEO') continue;
    if (rec.srcUsed === proxyPath) continue;
    hit += 1;
    rec.srcUsed = proxyPath;
    rec.clip.previewSource = proxyPath;
    hardReload(rec.node, proxyPath, rec.clip);
    clearLayerBroken(rec.clip, rec.node);
  }
  for (const t of (S.state ? S.state.tracks : [])) {
    for (const c of t.clips || []) if (c.source === sourcePath && c.kind === 'video') c.previewSource = proxyPath;
  }
  if (hit) toast('预览代理就绪', '该素材现在可以实时预览（导出仍用原片）', 'ok');
}

/** undo a quality-driven proxy swap and go back to the original file */
function swapToOriginal(sourcePath) {
  proxyOf.delete(sourcePath);
  for (const [, rec] of els) {
    if (rec.kind !== 'video' || !rec.clip || rec.clip.source !== sourcePath) continue;
    if (rec.srcUsed === sourcePath) continue;
    rec.srcUsed = sourcePath;
    rec.clip.previewSource = sourcePath;
    hardReload(rec.node, sourcePath, rec.clip);
  }
  for (const t of (S.state ? S.state.tracks : [])) {
    for (const c of t.clips || []) if (c.source === sourcePath && c.kind === 'video') c.previewSource = sourcePath;
  }
}

/**
 * Replace a <video> element's media and force the pipeline to rebuild.
 *
 * Assigning src alone is NOT enough after the underlying file was deleted or
 * replaced at the same path: the element keeps the old (now unlinked) handle and
 * the audio pipeline dies with `PIPELINE_ERROR_DECODE: Failed to send audio
 * packet for...`. Clearing the attribute and calling load() detaches that handle
 * first, which is the only way the element picks up the new bytes on Windows.
 */
function hardReload(node, srcPath, clip) {
  const wasPlaying = S.playing;
  const at = clip ? (clip.in || 0) + Math.max(0, S.playhead - clip.start) * (clip.speed || 1) : 0;
  const wantTime = Number.isFinite(at) && at > 0 ? at : 0;
  try { node.pause(); } catch (e) { /* ignore */ }
  try { node.removeAttribute('src'); node.load(); } catch (e) { /* ignore */ }
  /* one macrotask so the element finishes detaching before the new source lands */
  setTimeout(() => {
    try {
      node.src = mediaUrl(srcPath);
      node.load();
      node.style.display = '';
      node.style.background = 'none';
      node.addEventListener('loadedmetadata', () => {
        try { node.currentTime = wantTime; } catch (e) { /* ignore */ }
        if (wasPlaying) node.play().catch(() => { /* ignore */ });
      }, { once: true });
    } catch (e) { /* ignore */ }
  }, 60);
}

/** Fall back to a still frame when the video really cannot play. */
async function markLayerBroken(c, node, reason) {
  node.style.display = '';
  node.style.opacity = node.style.opacity || '1';
  showLayerNotice(c, node, reason || '无法预览');
  try {
    const w = Math.round(((S.state && S.state.width) || 1920) * (quality || 1));
    const r = await window.yg.aiInvoke('export.frame', { t: S.playhead, width: w });
    if (r.ok && r.result && r.result.dataUrl) {
      node.setAttribute('poster', r.result.dataUrl);
      node.style.background = `url(${r.result.dataUrl}) center/contain no-repeat`;
    }
  } catch (e) { /* ignore */ }
}
function clearLayerBroken(c, node) {
  node.style.background = 'none';
  const badge = node.parentElement && node.parentElement.querySelector('.layer-notice');
  if (badge) badge.remove();
}
function showLayerNotice(c, node, text) {
  const st = document.getElementById('stage');
  if (!st) return;
  let n = st.querySelector('.layer-notice');
  if (!n) {
    n = el('div', { class: 'layer-notice' });
    st.appendChild(n);
  }
  n.textContent = text;
  clearTimeout(showLayerNotice._t);
  showLayerNotice._t = setTimeout(() => { if (n.textContent === text) n.remove(); }, 6000);
}

/* ---- SVG 滤镜：CSS 无法表达的特效用内联 SVG 近似（noise/posterize/chroma）。
   导出端对应 ffmpeg noise/lutrgb/chromakey，这里是预览 stand-in。 ---- */
const SVG_NS = 'http://www.w3.org/2000/svg';
const fxMade = new Set();

function svgEl(tag, attrs) {
  const n = document.createElementNS(SVG_NS, tag);
  for (const k of Object.keys(attrs || {})) n.setAttribute(k, String(attrs[k]));
  return n;
}

function fxRef(id, build) {
  let svg = document.getElementById('ygFxSvg');
  if (!svg) {
    svg = svgEl('svg', { width: 0, height: 0 });
    svg.id = 'ygFxSvg';
    svg.style.position = 'absolute';
    svg.appendChild(svgEl('defs'));
    document.body.appendChild(svg);
  }
  if (!fxMade.has(id)) {
    fxMade.add(id);
    svg.firstChild.appendChild(build());
  }
  return `url(#${id})`;
}

/* 噪点：feTurbulence 灰度颗粒 overlay 混合，强度量化为 10 档 */
function fxNoiseRef(amount) {
  const lvl = Math.max(1, Math.min(10, Math.round(clamp(amount == null ? 0.5 : amount, 0, 1) * 10)));
  return fxRef(`ygFxNoise${lvl}`, () => {
    const f = svgEl('filter', { id: `ygFxNoise${lvl}`, 'color-interpolation-filters': 'sRGB' });
    f.appendChild(svgEl('feTurbulence', { type: 'fractalNoise', baseFrequency: '0.9', numOctaves: '2', seed: '7', stitchTiles: 'stitch', result: 't' }));
    f.appendChild(svgEl('feColorMatrix', { in: 't', type: 'saturate', values: '0', result: 'g' }));
    const gain = svgEl('feComponentTransfer', { in: 'g', result: 'gn' });
    gain.appendChild(svgEl('feFuncA', { type: 'linear', slope: String(0.2 + lvl * 0.1), intercept: '0' }));
    f.appendChild(gain);
    f.appendChild(svgEl('feBlend', { in: 'SourceGraphic', in2: 'gn', mode: 'overlay' }));
    return f;
  });
}

/* 色阶：4 级 discrete，对应 lutrgb trunc(val/64)*64 */
function fxPosterizeRef() {
  return fxRef('ygFxPosterize', () => {
    const f = svgEl('filter', { id: 'ygFxPosterize', 'color-interpolation-filters': 'sRGB' });
    const t = svgEl('feComponentTransfer');
    for (const ch of ['R', 'G', 'B']) t.appendChild(svgEl(`feFunc${ch}`, { type: 'discrete', tableValues: '0 0.251 0.502 0.753' }));
    f.appendChild(t);
    return f;
  });
}

/* 绿幕抠像：alpha = relu(G-R)*relu(G-B)，阈值≈chromakey 0.16，黄色/青色不被误抠 */
function fxChromaRef() {
  return fxRef('ygFxChroma', () => {
    const f = svgEl('filter', { id: 'ygFxChroma', 'color-interpolation-filters': 'sRGB' });
    f.appendChild(svgEl('feColorMatrix', { in: 'SourceGraphic', type: 'matrix', values: '1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  -1 1 0 0 0', result: 'gr' }));
    f.appendChild(svgEl('feColorMatrix', { in: 'SourceGraphic', type: 'matrix', values: '1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 1 -1 0 0', result: 'gb' }));
    f.appendChild(svgEl('feComposite', { in: 'gr', in2: 'gb', operator: 'arithmetic', k1: '1', k2: '0', k3: '0', k4: '0', result: 'm' }));
    const tr = svgEl('feComponentTransfer', { in: 'm', result: 'mm' });
    tr.appendChild(svgEl('feFuncA', { type: 'linear', slope: '8', intercept: '-1.45' }));
    f.appendChild(tr);
    f.appendChild(svgEl('feGaussianBlur', { in: 'mm', stdDeviation: '0.7', result: 'soft' }));
    f.appendChild(svgEl('feComposite', { in: 'SourceGraphic', in2: 'soft', operator: 'out' }));
    return f;
  });
}

function cssFilter(c) {
  const f = [];
  const refs = [];
  for (const e of c.effects || []) {
    const p = e.params || {};
    if (e.type === 'brightness') f.push(`brightness(${1 + (p.amount || 0)})`);
    if (e.type === 'contrast') f.push(`contrast(${1 + (p.amount || 0)})`);
    if (e.type === 'saturation') f.push(`saturate(${1 + (p.amount || 0)})`);
    if (e.type === 'blur') f.push(`blur(${Math.max(0, (p.radius || 6)) / 3}px)`);
    if (e.type === 'grayscale') f.push('grayscale(1)');
    if (e.type === 'sepia') f.push('sepia(.85)');
    if (e.type === 'invert') f.push('invert(1)');
    if (e.type === 'gamma') f.push(`brightness(${(p.amount || 1) * 0.9 + 0.1})`);
    if (e.type === 'exposure') f.push(`brightness(${1 + (p.amount || 0) * 0.25})`);
    if (e.type === 'sharpen') f.push(`contrast(${1 + (p.amount == null ? 0.3 : p.amount) * 0.12})`);
    if (e.type === 'glow') f.push('brightness(1.06) blur(.6px)');
    if (e.type === 'temperature') f.push(`hue-rotate(${-(p.amount || 0) * 0.25}deg) saturate(${1 + Math.abs(p.amount || 0) / 300})`);
    if (e.type === 'mirror') f.push((p.axis || 'horizontal') === 'vertical' ? 'scaleY(-1)' : 'scaleX(-1)');
    if (e.type === 'noise') refs.unshift(fxNoiseRef(p.amount));
    if (e.type === 'posterize') refs.unshift(fxPosterizeRef());
    if (e.type === 'chroma') refs.unshift(fxChromaRef());
  }
  const all = [...refs, ...f];
  return all.join(' ') || 'none';
}

function uiScale() {
  if (!stage || !S.state || !S.state.width) return 1;
  return Math.max(0.05, stage.clientWidth / S.state.width);
}

function positionLayer(rec, c, tr, t) {
  rec.clip = c; rec.tr = tr;
  const W = S.state.width; const H = S.state.height;
  const k = uiScale();
  const trf = c.transform || {};
  const sw = c.sourceWidth || W; const sh = c.sourceHeight || H;
  const fit = Math.min(W / sw, H / sh);
  const sc = (trf.scale || 1) * fit;
  const n = rec.node;
  n.style.opacity = String((c.opacity == null ? 1 : c.opacity) * fadeAt(c, t));
  n.style.filter = cssFilter(c);
  n.style.boxShadow = (c.effects || []).some((e) => e.type === 'vignette') ? 'inset 0 0 80px 20px rgba(0,0,0,.75)' : '';
  n.style.mixBlendMode = c.blend && c.blend !== 'normal' ? c.blend : 'normal';

  if (c.kind === 'text') {
    const tx = c.text || {};
    n.textContent = tx.content || '';
    n.style.fontSize = `${Math.round(num(tx.fontSize, 64) * uiScale())}px`;
    n.style.color = tx.color || '#fff';
    n.style.fontFamily = tx.font && !/[\\/]/.test(tx.font) ? tx.font : '';
    n.style.textAlign = tx.align || 'center';
    if (tx.bg) { n.style.background = hexA(tx.bg.color || '#000', tx.bg.opacity == null ? .5 : tx.bg.opacity); n.style.padding = `${Math.round((tx.bg.pad == null ? 12 : tx.bg.pad) * k)}px`; }
    else n.style.background = 'transparent';
    if (tx.stroke && tx.stroke.width) { n.style.webkitTextStroke = `${(tx.stroke.width * k).toFixed(2)}px ${tx.stroke.color || '#000'}`; }
    else n.style.webkitTextStroke = '0';
    n.style.maxWidth = '94%';
    const cx = (tx.x == null ? W / 2 : tx.x); const cy = (tx.y == null ? H / 2 : tx.y);
    n.style.left = (cx / W * 100) + '%'; n.style.top = (cy / H * 100) + '%';
    n.style.transform = `translate(-50%,-50%) scale(${trf.scale || 1}) rotate(${trf.rotation || 0}deg)`;
    n.style.width = 'auto'; n.style.height = 'auto';
    return;
  }
  // media layers are sized to source scaled by fit*scale, expressed in % of stage
  const wPct = (sw * sc / W) * 100; const hPct = (sh * sc / H) * 100;
  n.style.width = wPct + '%'; n.style.height = hPct + '%';
  n.style.objectFit = c.objectFit || 'contain';
  const ox = ((trf.x || 0) / W) * 100; const oy = ((trf.y || 0) / H) * 100;
  n.style.left = (50 + ox) + '%'; n.style.top = (50 + oy) + '%';
  n.style.transform = `translate(-50%,-50%) rotate(${trf.rotation || 0}deg)${trf.flip ? ' scaleX(-1)' : ''}`;
  n.style.zIndex = String((tr.index || 0) + 1);
}

function fadeAt(c, t) {
  const local = t - c.start; let a = 1;
  if (c.fade && c.fade.in > 0) a *= Math.min(1, local / c.fade.in);
  if (c.fade && c.fade.out > 0) a *= Math.min(1, Math.max(0, (c.duration - local) / c.fade.out));
  return clamp(a, 0, 1);
}

/* ---- audio sync ---- */
function syncAudio(t) {
  const master = S.state ? (S.state.masterVolume == null ? 1 : S.state.masterVolume) : Number($('#masterVol') ? $('#masterVol').value : 1);
  const rate = clamp(S.rate || 1, 0.1, 4);
  for (const [, rec] of els) {
    if (rec.kind !== 'video' && rec.kind !== 'audio') continue;
    const c = rec.clip; const v = rec.node;
    const local = t - c.start;
    const srcT = (c.in || 0) + local * (c.speed || 1);
    const wantPlay = S.playing && !c.muted && !(rec.tr && rec.tr.muted) && local >= -0.01 && local <= c.duration + 0.01;
    v.volume = clamp((c.volume == null ? 1 : c.volume) * master * (rec.tr ? (rec.tr.volume == null ? 1 : rec.tr.volume) : 1), 0, 1);
    v.muted = false;
    v.playbackRate = clamp((c.speed || 1) * rate, 0.06, 16);
    if (wantPlay) {
      if (Math.abs(v.currentTime - srcT) > 0.32) { try { v.currentTime = srcT; } catch (e) { /* ignore */ } }
      if (v.paused) v.play().catch(() => { /* ignore */ });
    } else {
      if (!v.paused) v.pause();
      if (Math.abs(v.currentTime - srcT) > 0.08) { try { v.currentTime = Math.max(0, srcT); } catch (e) { /* ignore */ } }
    }
  }
}

function setMasterGain(v) {
  if (S.state) S.state.masterVolume = v;
  api('settings.set', { volume: v }).catch(() => { /* ignore */ });
  syncAudio(S.playhead);
}

/* ---- clock ---- */
function startClock() {
  let last = performance.now();
  let lastSync = 0;
  const step = (now) => {
    const dt = (now - last) / 1000; last = now;
    if (S.playing && S.state) {
      if (typeof clearAssetPreview === 'function') clearAssetPreview();
      const dur = S.state.duration || 0;
      S.playhead += dt * clamp(S.rate || 1, 0.1, 4);
      if (S.playhead >= dur) { S.playhead = dur; S.playing = false; window.yg.setPlaying(false); $('#playIcon').innerHTML = '<path d="M8 5l11 7-11 7z"/>'; }
      $('#tcNow').textContent = tc(S.playhead, S.fps);
      renderPreviewLayers();
      drawRulerSoft();
      // keep the backend playhead in sync (throttled) so AI tools see the same time
      if (now - lastSync > 250) { lastSync = now; window.yg.seek(S.playhead).catch(() => { /* ignore */ }); }
    }
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
window.startClock = startClock;
function drawRulerSoft() { if (typeof drawRuler === 'function') { try { drawRuler(); drawTracks(); } catch (e) { /* ignore */ } } }

/* ---- HUD ---- */
function paintInfo() {
  let info = $('#stageInfo');
  if (!info) {
    info = el('div', { id: 'stageInfo', style: 'position:absolute;left:8px;bottom:8px;display:flex;gap:6px;z-index:9;font:11px var(--mono);pointer-events:none' });
    stage.appendChild(info);
  }
  const n = (S.state.tracks || []).filter((t) => t.kind === 'video' && !t.hidden).reduce((a, t) => a + clipsUnder(S.state, S.playhead).filter((x) => x.tr.id === t.id).length, 0);
  info.innerHTML = '';
  info.appendChild(el('span', { text: `${S.state.width}×${S.state.height} · ${S.state.fps}fps`, style: 'background:rgba(0,0,0,.55);padding:2px 7px;border-radius:5px;color:#8a94ab' }));
  if (n) info.appendChild(el('span', { text: `${n} 层`, style: 'background:rgba(108,92,255,.4);padding:2px 7px;border-radius:5px;color:#fff' }));
}
