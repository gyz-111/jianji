/* timeline: canvas ruler + tracks + clips, drag / trim / select / snap */
'use strict';

let canvas, ctx, ruler, rctx, heads;
let drag = null;          // active interaction
let hover = null;         // {clipId, edge}
const PAD_TOP = 0;
const HEAD_W = () => parseInt(getComputedStyle(document.documentElement).getPropertyValue('--head-w'), 10) || 184;
const TRACK_H = () => parseInt(getComputedStyle(document.documentElement).getPropertyValue('--track-h'), 10) || 56;

function initTimeline() {
  canvas = $('#tlCanvas'); ctx = canvas.getContext('2d');
  ruler = $('#ruler'); rctx = ruler.getContext('2d');
  heads = $('#trackHeads');
  bindTimelinePointer();
  bindRuler();
  bindHeads();
  bindDrop();
  const ro = new ResizeObserver(() => { sizeCanvases(); drawAll(); });
  ro.observe($('#tlScroll'));
  $('#tlScroll').addEventListener('scroll', () => { heads.scrollTop = $('#tlScroll').scrollTop; syncScroll(); });
  $('#zoomRange').addEventListener('input', (e) => { S.zoom = Number(e.target.value); drawAll(); });
  $('#btnFit').addEventListener('click', fitZoom);
  $('#tlResize').addEventListener('pointerdown', startTlResize);
  $('#mediaSearch').addEventListener('input', renderAssets);
  $('#mediaFilter').addEventListener('change', renderAssets);
}
window.initTimeline = initTimeline;

function sizeCanvases() {
  const dpr = window.devicePixelRatio || 1;
  const total = durationSec();
  const w = Math.max($('#tlScroll').clientWidth, Math.round(total * pxPerSec()) + 140);
  const h = Math.max(120, (S.state ? S.state.tracks.length : 2) * TRACK_H() + 8);
  canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
  canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const rw = $('#tlScroll').clientWidth;
  ruler.width = Math.round(rw * dpr); ruler.height = Math.round(34 * dpr);
  ruler.style.width = rw + 'px';
  rctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  canvas._logicalW = w; canvas._logicalH = h;
}
function pxPerSec() { return S.zoom; }
function durationSec() { return Math.max(0.5, (S.state && S.state.duration) || 0); }
function tToX(t) { return t * pxPerSec(); }
function xToT(x) { return x / pxPerSec(); }
function viewT0() { return xToT($('#tlScroll').scrollLeft); }

function drawAll() {
  if (!canvas) return;
  sizeCanvases();
  drawRuler();
  drawTracks();
  renderHeads();
  updateStats();
}
window.drawAll = drawAll;

/* ---------------- ruler ---------------- */
function drawRuler() {
  const w = ruler.clientWidth; const h = 34;
  rctx.clearRect(0, 0, w, h);
  rctx.fillStyle = 'rgba(10,12,18,.0)'; rctx.fillRect(0, 0, w, h);
  const t0 = viewT0(); const t1 = t0 + xToT(w);
  // choose step
  const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  let step = steps.find((s) => s * pxPerSec() > 78) || 900;
  const minor = step / (step >= 60 ? 6 : step >= 5 ? 5 : 10);
  rctx.font = '10px "Cascadia Mono",Consolas,monospace';
  rctx.textBaseline = 'middle';
  for (let t = Math.floor(t0 / minor) * minor; t < t1 + minor; t += minor) {
    if (t < 0) continue;
    const x = tToX(t) - $('#tlScroll').scrollLeft;
    const isMajor = Math.abs(t / step - Math.round(t / step)) < 1e-6;
    rctx.strokeStyle = isMajor ? 'rgba(160,175,205,.36)' : 'rgba(120,135,165,.16)';
    rctx.beginPath(); rctx.moveTo(x + .5, isMajor ? 14 : 24); rctx.lineTo(x + .5, h - 1); rctx.stroke();
    if (isMajor) {
      rctx.fillStyle = 'rgba(190,202,228,.75)';
      const label = step >= 60 ? mmss(t) : t.toFixed(step < 1 ? 1 : 0) + 's';
      rctx.fillText(label, x + 4, 9);
    }
  }
  // playhead marker in ruler
  const px = tToX(S.playhead) - $('#tlScroll').scrollLeft;
  rctx.fillStyle = '#4cc9f0';
  rctx.beginPath(); rctx.moveTo(px - 5, 0); rctx.lineTo(px + 5, 0); rctx.lineTo(px, 9); rctx.closePath(); rctx.fill();
  rctx.fillRect(px - .5, 8, 1, h - 8);
}
function mmss(t) {
  const m = Math.floor(t / 60), s = Math.round(t % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

/* ---------------- tracks & clips ---------------- */
function drawTracks() {
  const H = canvas._logicalH; const W = canvas._logicalW;
  ctx.clearRect(0, 0, W, H);
  const tracks = (S.state && S.state.tracks) || [];
  const th = TRACK_H();

  for (let i = 0; i < tracks.length; i += 1) {
    const t = tracks[i]; const y0 = i * th;
    // lane bg
    ctx.fillStyle = i % 2 ? 'rgba(255,255,255,.014)' : 'rgba(0,0,0,.10)';
    ctx.fillRect(0, y0, W, th);
    ctx.strokeStyle = 'rgba(35,42,61,.9)'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, y0 + th - .5); ctx.lineTo(W, y0 + th - .5); ctx.stroke();
    if (t.hidden) { ctx.fillStyle = 'rgba(120,130,150,.06)'; ctx.fillRect(0, y0, W, th); }

    // time grid
    const t1 = xToT(W);
    let step = [0.5, 1, 2, 5, 10, 30, 60].find((s) => s * pxPerSec() > 78) || 120;
    ctx.strokeStyle = 'rgba(120,135,170,.07)';
    for (let x = 0; x < t1; x += step) { const px = Math.round(tToX(x)) + .5; ctx.beginPath(); ctx.moveTo(px, y0); ctx.lineTo(px, y0 + th); ctx.stroke(); }

    for (const c of t.clips) drawClip(c, t, y0, th);
  }

  // markers lane
  const mk = (S.state && S.state.markers) || [];
  for (const m of mk) {
    const x = tToX(m.time);
    ctx.fillStyle = m.color || '#ffd166';
    ctx.beginPath(); ctx.moveTo(x, H - 12); ctx.lineTo(x + 5, H - 5); ctx.lineTo(x - 5, H - 5); ctx.closePath(); ctx.fill();
    ctx.globalAlpha = .22; ctx.fillRect(x - .5, 0, 1, H - 12); ctx.globalAlpha = 1;
  }

  // playhead
  const px = tToX(S.playhead);
  ctx.strokeStyle = '#4cc9f0'; ctx.lineWidth = 1.4;
  ctx.beginPath(); ctx.moveTo(px + .5, 0); ctx.lineTo(px + .5, H); ctx.stroke();
  ctx.fillStyle = 'rgba(76,201,240,.14)'; ctx.fillRect(px - 1, 0, 2, H);
}

function roundRect(c, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  c.beginPath();
  c.moveTo(x + rr, y); c.lineTo(x + w - rr, y); c.quadraticCurveTo(x + w, y, x + w, y + rr);
  c.lineTo(x + w, y + h - rr); c.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  c.lineTo(x + rr, y + h); c.quadraticCurveTo(x, y + h, x, y + h - rr);
  c.lineTo(x, y + rr); c.quadraticCurveTo(x, y, x + rr, y); c.closePath();
}

function drawClip(c, t, y0, th) {
  const x = tToX(c.start); const w = Math.max(3, c.duration * pxPerSec());
  const pad = 3; const y = y0 + pad; const h = th - pad * 2;
  const sel = S.sel.has(c.id);
  const base = (window.KIND_COLOR || {})[c.kind] || '#6c5cff';
  const hov = hover && hover.clipId === c.id;

  // body
  const g = ctx.createLinearGradient(0, y, 0, y + h);
  g.addColorStop(0, hexA(base, sel ? .95 : .7)); g.addColorStop(1, hexA(shade(base, -34), sel ? .92 : .62));
  roundRect(ctx, x, y, w, h, 6); ctx.fillStyle = g; ctx.fill();

  // inner media strip / waveform
  if (c.kind === 'audio') {
    drawWaveIn(ctx, c, x, y, w, h, sel);
  } else if (c.kind === 'video') {
    drawFilmstrip(ctx, c, x, y, w, h);
  } else if (c.kind === 'text') {
    ctx.save(); roundRect(ctx, x, y, w, h, 6); ctx.clip();
    ctx.fillStyle = 'rgba(0,0,0,.22)'; ctx.fillRect(x, y, w, h);
    ctx.font = '600 11px var(--font),sans-serif'; ctx.fillStyle = 'rgba(255,255,255,.92)'; ctx.textBaseline = 'middle';
    const txt = (c.text && c.text.content) ? c.text.content.replace(/\n/g, ' ') : 'Text';
    ctx.fillText(clipText(txt, ctx, w - 14), x + 7, y + h / 2);
    ctx.restore();
  }

  // border + selection glow
  roundRect(ctx, x + .5, y + .5, w - 1, h - 1, 6);
  ctx.strokeStyle = sel ? '#ffffff' : hov ? hexA('#ffffff', .55) : hexA('#000000', .45);
  ctx.lineWidth = sel ? 1.8 : 1; ctx.stroke();
  if (sel) { ctx.shadowColor = base; ctx.shadowBlur = 14; ctx.stroke(); ctx.shadowBlur = 0; }

  // top accent bar for kinds
  ctx.fillStyle = hexA('#ffffff', .22);
  roundRect(ctx, x + 1, y + 1, w - 2, 2.5, 2); ctx.fill();

  if (w > 62) {
    ctx.font = '600 10.5px "Segoe UI",sans-serif'; ctx.fillStyle = 'rgba(255,255,255,.95)'; ctx.textBaseline = 'top';
    ctx.fillText(clipText(c.name || c.kind, ctx, w - 12), x + 6, y + 6);
    ctx.font = '9.5px "Cascadia Mono",Consolas,monospace'; ctx.fillStyle = 'rgba(255,255,255,.66)';
    ctx.fillText(fmtT(c.duration), x + 6, y + h - 13);
    // badges
    let bx = x + w - 6; ctx.textAlign = 'right'; ctx.textBaseline = 'bottom';
    const badges = [];
    if (c.speed && c.speed !== 1) badges.push(c.speed + 'x');
    if (c.effects && c.effects.length) badges.push('✦' + c.effects.length);
    if (c.muted) badges.push('🔇');
    if (c.transitionOut) badges.push('⇄');
    for (const b of badges) { ctx.fillStyle = 'rgba(255,255,255,.8)'; ctx.fillText(b, bx, y + h - 4); bx -= ctx.measureText(b).width + 7; }
    ctx.textAlign = 'left';
  }
  // transition wedge
  if (c.transitionOut && w > 20) {
    ctx.fillStyle = 'rgba(255,209,102,.85)';
    ctx.beginPath(); ctx.moveTo(x + w, y); ctx.lineTo(x + w, y + Math.min(h, 13)); ctx.lineTo(x + w - 9, y); ctx.closePath(); ctx.fill();
  }
  if (c.locked) { ctx.fillStyle = 'rgba(255,92,114,.9)'; ctx.font = '10px sans-serif'; ctx.fillText('🔒', x + w - 14, y + 12); }
}

function clipText(txt, c, max) {
  txt = String(txt || ''); if (c.measureText(txt).width <= max) return txt;
  let n = txt.length; while (n > 1 && c.measureText(txt.slice(0, n) + '…').width > max) n -= 1;
  return txt.slice(0, Math.max(1, n)) + '…';
}
function drawFilmstrip(c, x, y, w, h) {
  const frames = S.thumbs.get(c.source) && S.thumbs.get(c.source).frames;
  ctx.save(); roundRect(ctx, x + 1, y + 1, w - 2, h - 2, 5); ctx.clip();
  ctx.fillStyle = 'rgba(0,0,0,.28)'; ctx.fillRect(x, y, w, h);
  if (frames && frames.length) {
    const cw = Math.max(14, (c.sourceDuration || c.duration) * pxPerSec() / frames.length);
    const first = Math.floor(((c.in || 0) * pxPerSec()) / cw);
    for (let i = first; i * cw - (c.in || 0) * pxPerSec() < w + cw; i += 1) {
      const f = frames[i % frames.length]; if (!f) break;
      const img = thumbImage(f);
      if (img) ctx.drawImage(img, x + i * cw - (c.in || 0) * pxPerSec(), y, cw + 1, h);
    }
  }
  ctx.globalAlpha = .22; ctx.fillStyle = '#6c5cff'; ctx.fillRect(x, y, w, h); ctx.globalAlpha = 1;
  ctx.restore();
}
const IMG_CACHE = new Map();
function thumbImage(src) {
  if (IMG_CACHE.has(src)) return IMG_CACHE.get(src);
  const im = new Image(); im.src = src; IMG_CACHE.set(src, im);
  if (!im.complete) im.onload = () => { if (typeof drawAll === 'function') scheduleDraw(); };
  return im;
}
let drawTimer = null;
function scheduleDraw() { if (drawTimer) return; drawTimer = setTimeout(() => { drawTimer = null; drawAll(); renderPreviewLayers(); }, 90); }

function drawWaveIn(ctx, c, x, y, w, h, sel) {
  const url = S.waves.get(c.source);
  ctx.save(); roundRect(ctx, x + 1, y + 1, w - 2, h - 2, 5); ctx.clip();
  ctx.fillStyle = 'rgba(0,0,0,.26)'; ctx.fillRect(x, y, w, h);
  if (url) {
    const img = thumbImage(url);
    if (img && img.naturalWidth) {
      const sx = ((c.in || 0) / (c.sourceDuration || 1)) * img.naturalWidth;
      const sw = Math.max(2, (c.duration / (c.sourceDuration || 1)) * img.naturalWidth);
      ctx.globalAlpha = .9; ctx.drawImage(img, sx, 0, sw, img.naturalHeight, x, y + 4, w, h - 8); ctx.globalAlpha = 1;
    }
  } else {
    ctx.strokeStyle = 'rgba(255,255,255,.35)'; ctx.lineWidth = 1; ctx.beginPath();
    for (let i = 0; i < w; i += 2) { const v = Math.sin((i + (c.in || 0) * 40) * 0.11) * (h * 0.22) * (0.4 + Math.random() * 0.6); ctx.lineTo(x + i, y + h / 2 + v); }
    ctx.stroke();
    if (c.source) loadWave({ path: c.source });
  }
  ctx.restore();
}

function hexA(hex, a) {
  const c = hex.replace('#', '');
  const n = c.length === 3 ? c.split('').map((x) => x + x).join('') : c;
  const r = parseInt(n.slice(0, 2), 16), g = parseInt(n.slice(2, 4), 16), b = parseInt(n.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${a})`;
}
function shade(hex, amt) {
  const c = hex.replace('#', ''); const n = c.length === 3 ? c.split('').map((x) => x + x).join('') : c;
  const f = (i) => clamp(parseInt(n.slice(i, i + 2), 16) + amt, 0, 255);
  return `#${[f(0), f(2), f(4)].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}
window.hexA = hexA; window.shade = shade;

/* ---------------- heads ---------------- */
function renderHeads() {
  if (!heads) return;
  const tracks = (S.state && S.state.tracks) || [];
  if (heads.childElementCount !== tracks.length) {
    heads.innerHTML = '';
    for (const t of tracks) {
      const h = el('div', { class: 'tk-head', 'data-id': t.id, style: `--tc:${(window.KIND_COLOR || {}).video && t.kind === 'audio' ? '#2dd4a7' : t.kind === 'audio' ? '#2dd4a7' : '#6c5cff'}` }, [
        el('div', { class: 'tk-row1' }, [
          el('span', { class: 'tk-kind', text: t.kind === 'audio' ? 'AUD' : 'VID' }),
          el('span', { class: 'tk-name', text: t.name, contenteditable: 'false' }),
          el('div', { class: 'tk-tools' }, [
            el('button', { class: `tkt eye${t.hidden ? ' on' : ''}`, 'data-t': 'hidden', title: '隐藏/显示', html: t.hidden ? '🚫' : '👁' }),
            el('button', { class: `tkt${t.muted ? ' on' : ''}`, 'data-t': 'muted', title: '静音', html: t.muted ? '🔇' : '🔊' }),
            el('button', { class: `tkt lock${t.locked ? ' on' : ''}`, 'data-t': 'locked', title: '锁定', html: t.locked ? '🔒' : '🔓' }),
          ]),
        ]),
        el('div', { class: 'tk-row2' }, [
          el('input', { class: 'tk-vol', type: 'range', min: '0', max: '2', step: '0.01', value: String(t.volume), title: '音量' }),
          el('span', { class: 'tk-clips', text: String(t.clipCount) }),
        ]),
      ]);
      heads.appendChild(h);
    }
  } else {
    // patch in place (keeps focus/drag state)
    Array.from(heads.children).forEach((h, i) => {
      const t = tracks[i]; if (!t) return;
      const nm = $('.tk-name', h); if (nm && document.activeElement !== nm && nm.textContent !== t.name) nm.textContent = t.name;
      $('.tk-clips', h).textContent = String(t.clipCount);
      h.querySelector('[data-t=hidden]').classList.toggle('on', !!t.hidden);
      h.querySelector('[data-t=muted]').classList.toggle('on', !!t.muted);
      h.querySelector('[data-t=locked]').classList.toggle('on', !!t.locked);
    });
  }
}
function bindHeads() {
  heads.addEventListener('click', async (e) => {
    const h = e.target.closest('.tk-head'); if (!h) return;
    const id = h.dataset.id; const t = (S.state.tracks || []).find((x) => x.id === id); if (!t) return;
    const btn = e.target.closest('.tkt');
    if (btn) {
      const k = btn.dataset.t;
      await window.yg.updateTrack(id, { [k]: !t[k] });
      refresh(); return;
    }
    S.trackSel = new Set([id]); renderHeads();
  });
  heads.addEventListener('dblclick', (e) => {
    const nm = e.target.closest('.tk-name'); if (!nm) return;
    nm.contentEditable = 'true'; nm.focus();
    const fin = async () => { nm.contentEditable = 'false'; await window.yg.updateTrack(nm.closest('.tk-head').dataset.id, { name: nm.textContent.trim() || nm.closest('.tk-head').querySelector('.tk-kind').textContent }); refresh(); };
    nm.addEventListener('blur', fin, { once: true });
    nm.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); nm.blur(); } });
  });
  heads.addEventListener('input', (e) => {
    if (!e.target.classList.contains('tk-vol')) return;
    const id = e.target.closest('.tk-head').dataset.id;
    window.yg.updateTrack(id, { volume: Number(e.target.value) });
  });
}

/* ---------------- hit testing ---------------- */
function clipAt(clientX, clientY) {
  const r = canvas.getBoundingClientRect();
  const x = clientX - r.left; const y = clientY - r.top;
  const th = TRACK_H(); const ti = Math.floor(y / th);
  const t = ((S.state && S.state.tracks) || [])[ti]; if (!t || t.locked) return null;
  const localY = y - ti * th;
  for (let i = t.clips.length - 1; i >= 0; i -= 1) {
    const c = t.clips[i];
    const cx = tToX(c.start); const cw = Math.max(4, c.duration * pxPerSec());
    if (x >= cx - 5 && x <= cx + cw + 5 && localY >= 2 && localY <= th - 2) {
      const edge = Math.abs(x - cx) < 7 ? 'l' : Math.abs(x - (cx + cw)) < 7 ? 'r' : null;
      return { clip: c, track: t, edge, x, cx, cw };
    }
  }
  return null;
}

/* ---------------- ruler scrub ---------------- */
function bindRuler() {
  const scrub = (e) => {
    const r = ruler.getBoundingClientRect();
    const t = xToT(e.clientX - r.left + $('#tlScroll').scrollLeft);
    seek(clamp(t, 0, durationSec()), true);
  };
  ruler.addEventListener('pointerdown', (e) => {
    ruler.setPointerCapture(e.pointerId); scrub(e);
    const mv = (ev) => scrub(ev);
    const up = () => { ruler.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); };
    ruler.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
  });
  ruler.addEventListener('dblclick', () => togglePlay());
}

/* ---------------- main pointer interactions ---------------- */
function bindTimelinePointer() {
  canvas.addEventListener('pointermove', (e) => {
    if (drag) return;
    const hit = clipAt(e.clientX, e.clientY);
    const nh = hit ? { clipId: hit.clip.id, edge: hit.edge } : null;
    if (JSON.stringify(nh) !== JSON.stringify(hover)) { hover = nh; scheduleDraw(); }
    canvas.style.cursor = hit ? (hit.edge === 'l' || hit.edge === 'r' ? 'ew-resize' : 'grab') : 'default';
  });
  canvas.addEventListener('pointerleave', () => { if (!drag && hover) { hover = null; scheduleDraw(); } });

  canvas.addEventListener('pointerdown', async (e) => {
    if (e.button === 1) { return; }
    const hit = clipAt(e.clientX, e.clientY);
    const t = (S.state.tracks || []);
    if (!hit) {
      // click empty lane → deselect + seek on shift
      if (!e.shiftKey) { S.sel = new Set(); await window.yg.select({ clips: [] }); renderInspector(); scheduleDraw(); updateStats(); }
      return;
    }
    if (e.shiftKey || e.ctrlKey || e.metaKey) {
      if (S.sel.has(hit.clip.id)) S.sel.delete(hit.clip.id); else S.sel.add(hit.clip.id);
    } else if (!S.sel.has(hit.clip.id)) {
      S.sel = new Set([hit.clip.id]);
    }
    await window.yg.select({ clips: Array.from(S.sel) });
    renderInspector(); scheduleDraw(); updateStats();

    const th = TRACK_H();
    drag = {
      mode: hit.edge === 'l' ? 'trimL' : hit.edge === 'r' ? 'trimR' : 'move',
      id: hit.clip.id, startX: e.clientX, startY: e.clientY,
      orig: { start: hit.clip.start, duration: hit.clip.duration, in: hit.clip.in, track: hit.track.id, trackIndex: t.findIndex((x) => x.id === hit.track.id) },
      moved: false,
    };
    canvas.setPointerCapture(e.pointerId);
  });

  window.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.startX; const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
    drag.moved = true;
    const dt = xToT(dx);
    const c = findClip(drag.id); if (!c) return;
    if (drag.mode === 'move') {
      let ns = Math.max(0, drag.orig.start + dt);
      ns = snapped(ns, drag.id);
      const ti = Math.max(0, Math.min((S.state.tracks.length - 1), drag.orig.trackIndex + Math.round(dy / TRACK_H())));
      const target = S.state.tracks[ti];
      // a clip may only move to a track of its own family (audio -> audio, visual -> video)
      const wantKind = c.kind === 'audio' ? 'audio' : 'video';
      moveGhost(drag.id, ns, target && target.kind === wantKind ? target.id : null);
    } else if (drag.mode === 'trimL') {
      let ns = Math.max(0, snapped(drag.orig.start + dt, null, drag.id));
      const dmax = drag.orig.duration;
      if (drag.orig.start + dmax - ns < 0.05) ns = drag.orig.start + dmax - 0.05;
      trimGhost(drag.id, ns, drag.orig.start + dmax - ns, drag.orig.in + (ns - drag.orig.start));
    } else {
      let ne = Math.max(drag.orig.start + 0.05, snapped(drag.orig.start + drag.orig.duration + dt, null, drag.id));
      if (c.sourceDuration && c.kind === 'video') {
        const maxDur = Math.max(0.05, (c.sourceDuration - drag.orig.in) / (c.speed || 1));
        ne = Math.min(ne, drag.orig.start + maxDur);
      }
      trimGhost(drag.id, drag.orig.start, ne - drag.orig.start);
    }
  });

  window.addEventListener('pointerup', async () => {
    if (!drag) return;
    const d = drag; drag = null;
    canvas.style.cursor = 'default';
    if (!d.moved) return;
    const patch = pendingPatch[d.id];
    delete pendingPatch[d.id];
    if (!patch) return;
    try {
      if (d.mode === 'trimL' || d.mode === 'trimR') {
        await api('clip.trim', { clip: d.id, start: patch.start, duration: patch.duration, in: patch.in });
      } else if (patch.track) await api('clip.move', { clip: d.id, track: patch.track, start: patch.start });
      else if (patch.start !== undefined) await api('clip.move', { clip: d.id, start: patch.start });
      else await api('clip.trim', { clip: d.id, start: patch.start, duration: patch.duration, in: patch.in });
      refresh();
    } catch (e) { toast('操作失败', e.message, 'bad'); refresh(); }
  });
}
const pendingPatch = {};
function findClip(id) {
  for (const t of (S.state.tracks || [])) { const c = t.clips.find((x) => x.id === id); if (c) return { ...c, kindKind: c.kind, trackId: t.id }; }
  return null;
}
function moveGhost(id, start, trackId) {
  const c = findClip(id); if (!c) return;
  pendingPatch[id] = { start, track: trackId || undefined };
  mutateLocal(id, { start }); drawAll();
}
function trimGhost(id, start, duration, inn) {
  pendingPatch[id] = { start, duration, in: inn };
  mutateLocal(id, { start, duration, in: inn }); drawAll();
}
function mutateLocal(id, patch) {
  for (const t of (S.state.tracks || [])) { const c = t.clips.find((x) => x.id === id); if (c) Object.assign(c, patch); }
}
function snapped(v, ignoreId, alsoIgnore) {
  if (!S.snap) return Math.round(v * 1000) / 1000;
  const tol = Math.max(0.05, 8 / pxPerSec());
  const pts = [0, S.playhead];
  for (const t of (S.state.tracks || [])) for (const c of t.clips) {
    if (c.id === ignoreId || c.id === alsoIgnore) continue;
    pts.push(c.start, c.start + c.duration);
  }
  for (const m of ((S.state && S.state.markers) || [])) pts.push(m.time);
  let best = v, bd = tol;
  for (const p of pts) { const d = Math.abs(p - v); if (d < bd) { bd = d; best = p; } }
  return Math.round(best * 1000) / 1000;
}

function bindDrop() {
  const sc = $('#tlScroll');
  sc.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('text/ygcut-asset') || e.dataTransfer.types.includes('text/ygcut-effect') || e.dataTransfer.types.includes('text/ygcut-transition')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  sc.addEventListener('drop', async (e) => {
    e.preventDefault();
    const r = canvas.getBoundingClientRect();
    const t = xToT(e.clientX - r.left + 0);
    const th = TRACK_H(); const ti = Math.max(0, Math.min(S.state.tracks.length - 1, Math.floor((e.clientY - r.top) / th)));
    const path = e.dataTransfer.getData('text/ygcut-asset');
    const fx = e.dataTransfer.getData('text/ygcut-effect');
    const tr = e.dataTransfer.getData('text/ygcut-transition');
    if (path) {
      const a = S.assets.find((x) => x.path === path);
      const wantKind = a && a.kind === 'audio' ? 'audio' : 'video';
      let track = S.state.tracks[ti];
      if (!a) return;
      if (!track || track.kind !== wantKind || track.locked) track = S.state.tracks.find((x) => x.kind === wantKind && !x.locked);
      if (!track) return toast('没有可用轨道', '', 'warn');
      const c = await window.yg.addClip({ source: a.path, kind: a.kind === 'image' ? 'image' : (a.kind === 'audio' ? 'audio' : a.kind), track: track.id, start: Math.max(0, Math.round(t * 1000) / 1000), duration: a.kind === 'image' ? 3 : undefined });
      if (c.ok) { S.sel = new Set([c.result.id]); toast('已放置', `${a.name} → ${track.name}`, 'ok'); refresh(); }
    } else if (fx || tr) {
      const hit = clipAt(e.clientX, e.clientY);
      if (!hit) return toast('请拖到片段上', '', 'warn');
      S.sel = new Set([hit.clip.id]);
      if (fx) await applyFxToSelection(fx); else await applyTransitionToSelection(tr);
    }
  });
}

function startTlResize(e) {
  e.preventDefault();
  const sec = $('#timelineSection'); const y0 = e.clientY; const h0 = sec.offsetHeight;
  const mv = (ev) => {
    const h = clamp(h0 - (ev.clientY - y0), 150, window.innerHeight - 260);
    document.documentElement.style.setProperty('--tl-h', h + 'px'); S.tlHeight = h;
    drawAll();
  };
  const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); };
  window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
}

function fitZoom() {
  const w = $('#tlScroll').clientWidth - 40;
  S.zoom = clamp(w / Math.max(0.5, durationSec()), 6, 400);
  $('#zoomRange').value = String(Math.round(S.zoom));
  drawAll();
}
function syncScroll() { drawRuler(); }

function updateStats() {
  const st = S.state || {};
  const nc = (st.tracks || []).reduce((a, t) => a + t.clips.length, 0);
  $('#statClips').textContent = nc;
  $('#statTracks').textContent = (st.tracks || []).length;
  $('#statDur').textContent = fmtT(st.duration || 0);
  $('#tcTotal').textContent = tc(st.duration || 0, S.fps);
  $('#tcNow').textContent = tc(S.playhead, S.fps);
  $('#stSel').textContent = S.sel.size ? `已选 ${S.sel.size} 个片段` : '未选中';
}
window.updateStats = updateStats;

/* seek + transport */
async function seek(t, fast) {
  if (typeof clearAssetPreview === 'function') clearAssetPreview();
  S.playhead = Math.max(0, t);
  $('#tcNow').textContent = tc(S.playhead, S.fps);
  await window.yg.seek(S.playhead);
  if (!fast) drawAll(); else { drawRuler(); drawTracks(); }
  renderPreviewLayers();
  // auto follow
  const sc = $('#tlScroll'); const px = tToX(S.playhead);
  if (px < sc.scrollLeft + 30 || px > sc.scrollLeft + sc.clientWidth - 60) sc.scrollLeft = Math.max(0, px - sc.clientWidth * 0.3);
}
window.seek = seek;

async function togglePlay() {
  if (typeof clearAssetPreview === 'function') clearAssetPreview();
  S.playing = !S.playing;
  await window.yg.setPlaying(S.playing);
  $('#playIcon').innerHTML = S.playing ? '<path d="M8 5h3v14H8zM13 5h3v14h-3z"/>' : '<path d="M8 5l11 7-11 7z"/>';
}
window.togglePlay = togglePlay;

async function splitAtPlayhead() {
  if (!S.sel.size) { const r = await api('clip.split', { mode: 'all', time: S.playhead }); toast('已在播放头分割', `${r.count || 0} 处`); }
  else { const ids = Array.from(S.sel); const out = []; for (const id of ids) { try { out.push(await api('clip.split', { clip: id, time: S.playhead })); } catch (e) { /* ignore */ } } toast('分割完成', `${out.length} 个片段`); }
  refresh();
}
window.splitAtPlayhead = splitAtPlayhead;

async function deleteSelected() {
  const ids = Array.from(S.sel);
  await api('clip.remove', { clip: ids });
  S.sel = new Set();
  toast('已删除', `${ids.length} 个片段`);
  refresh();
}
window.deleteSelected = deleteSelected;

async function openExport() {
  $('#exportModal').classList.add('on');
  $('#exW').value = S.state.width; $('#exH').value = S.state.height; $('#exFps').value = S.state.fps;
}
window.openExport = openExport;
