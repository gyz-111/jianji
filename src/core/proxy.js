'use strict';
/**
 * Proxy media manager.
 *
 * Chromium cannot initialise an HEVC/AV1 hardware decoder on many machines
 * (error `PipelineStatus::DECODER_ERROR_NOT_SUPPORTED`), and 4K sources are far
 * too heavy for real-time multi-layer preview anyway. For every such source we
 * build a lightweight H.264 proxy once, cache it on disk, and let the preview
 * canvas play the proxy while export keeps using the untouched original.
 *
 * Hard guarantees this module keeps:
 *  - A proxy path is only ever exposed after the file is complete (atomic rename
 *    from a `.partial` sibling), so the player can never latch onto a half-written
 *    MP4 and report a decoder error.
 *  - ensureProxy() always resolves with the FINAL state, even when the same file
 *    was already queued by another caller, so callers never stay stuck on
 *    "running".
 *  - resolveProxy() finds any finished proxy by cache-key prefix, so a proxy built
 *    in a previous session is reused even when the asset map is empty (restored
 *    project, clip added straight from a path).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawn } = require('child_process');

/* codecs Chromium usually cannot decode without a platform extension/GPU */
const RISKY_CODECS = new Set(['hevc', 'h265', 'av1', 'prores', 'dnxhd', 'cineform', 'mpeg2video', 'vc1', 'wmv3', 'theora', 'ffv1']);
/* above this many pixels a source is always worth proxying for smooth preview */
const HEAVY_PIXELS = 1920 * 1080;
/* a finished proxy is never smaller than this; protects against stub files */
const MIN_PROXY_BYTES = 8192;

const jobs = new Map();   // outPath -> {status, progress, out, error, startedAt, promise, kill}
const index = new Map();  // sourceAbs -> meta

let PROXY_DIR = null;
function proxyDir(custom) {
  if (custom) { fs.mkdirSync(custom, { recursive: true }); return custom; }
  if (PROXY_DIR) return PROXY_DIR;
  const base = process.env.YGCUT_DATA || path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'YGCut');
  PROXY_DIR = path.join(base, 'proxy');
  fs.mkdirSync(PROXY_DIR, { recursive: true });
  return PROXY_DIR;
}

/** stable cache key: path + size + mtime, so re-imports and edits stay valid */
function keyFor(file) {
  const abs = path.resolve(file);
  let st;
  try { st = fs.statSync(abs); } catch (e) { return null; }
  const h = crypto.createHash('sha1').update(`${abs}|${st.size}|${Math.round(st.mtimeMs)}`).digest('hex').slice(0, 20);
  return { abs, key: h, size: st.size, mtime: st.mtimeMs };
}

function clampHeight(h) { return Math.max(240, Math.min(1080, Math.round(h || 540))); }

function proxyPathFor(file, opts = {}) {
  const k = keyFor(file);
  if (!k) return null;
  return path.join(proxyDir(opts.dir), `${k.key}-${clampHeight(opts.height)}p.mp4`);
}

/** does this probe result need a proxy for smooth preview? */
function needsProxy(info, opts = {}) {
  if (!info || info.kind !== 'video') return false;
  const codec = String(info.videoCodec || (info.streams || []).find((s) => s.type === 'video')?.codec || '').toLowerCase();
  if (RISKY_CODECS.has(codec)) return true;
  const px = (info.width || 0) * (info.height || 0);
  if (px > (opts.maxPixels || HEAVY_PIXELS)) return true;
  if ((info.fps || 0) > 62) return true;
  if ((info.bitrate || 0) > 40e6) return true;
  /* 10-bit and wide-gamut sources decode badly in the preview compositor */
  const pf = String(info.pixFmt || '').toLowerCase();
  if (pf && !/^(yuv420p|yuvj420p|nv12)$/.test(pf)) return true;
  return false;
}

function usable(p) {
  try { return !!p && fs.existsSync(p) && fs.statSync(p).size > MIN_PROXY_BYTES; } catch (e) { return false; }
}

/**
 * Find the proxy that actually exists for this source, whatever height it was
 * built at. Callers must not assume a fixed height: the importer picks a height
 * from the source resolution, so a lookup keyed on a different height used to
 * report "ready: false" even though a perfectly good proxy was already on disk.
 */
function resolveProxy(file, opts = {}) {
  if (!file) return null;
  const k = keyFor(file);
  if (!k) return null;
  const exact = proxyPathFor(file, opts);
  if (usable(exact)) return exact;
  let best = null;
  try {
    for (const f of fs.readdirSync(proxyDir(opts.dir))) {
      if (!f.startsWith(k.key) || !f.endsWith('.mp4')) continue;
      const full = path.join(proxyDir(opts.dir), f);
      if (!usable(full)) continue;
      const m = f.match(/-(\d+)p\.mp4$/);
      const h = m ? Number(m[1]) : 0;
      if (!best || h > best.h) best = { path: full, h };
    }
  } catch (e) { /* ignore */ }
  return best ? best.path : null;
}

function proxyInfo(file, opts = {}) {
  const existing = resolveProxy(file, opts);
  if (existing) return { path: existing, exists: true, status: 'ready', progress: 1 };
  const p = proxyPathFor(file, opts);
  if (!p) return { exists: false, status: 'none' };
  const job = jobs.get(p);
  return {
    path: p, exists: false,
    status: job ? job.status : 'none',
    progress: job ? job.progress : 0,
    error: job ? job.error : null,
  };
}

/* ---------- hw decode (best effort, always falls back to software) ---------- */
let HW = null;
function hwDecodeArgs(ff) {
  if (HW !== null) return HW;
  HW = [];
  try {
    const b = ff && ff.locateBin ? ff.locateBin() : null;
    if (b && b.ffmpeg) {
      const r = require('child_process').spawnSync(b.ffmpeg, ['-hide_banner', '-hwaccels'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
      const out = String(r.stdout || '');
      /* d3d11va offloads 4K HEVC decode on Windows; it never changes the output pixels */
      if (/\bd3d11va\b/.test(out)) HW = ['-hwaccel', 'd3d11va', '-hwaccel_output_format', 'd3d11'];
      else if (/\bdxva2\b/.test(out)) HW = ['-hwaccel', 'dxva2'];
    }
  } catch (e) { HW = []; }
  return HW;
}

function buildArgs(src, out, opts) {
  const height = clampHeight(opts.height);
  const fps = Math.max(12, Math.min(60, Math.round(opts.fps || 25)));
  const hw = opts.hw === false ? [] : hwDecodeArgs(opts.ff);
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    ...hw,
    '-i', src,
  ];
  /* explicit mapping keeps subtitle/data/attachment streams from breaking the MP4 mux */
  args.push('-map', '0:v:0', '-map', '0:a:0?');
  /* format=yuv420p also normalises 10-bit and full-range sources in one pass */
  args.push('-vf', `scale=-2:${height}:flags=bicubic,fps=${fps},format=yuv420p`);
  args.push(
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30',
    '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-color_range', 'tv',
    '-g', String(fps * 2), '-keyint_min', String(fps), '-sc_threshold', '0',
    '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
    '-movflags', '+faststart',
    '-f', 'mp4',
    out,
  );
  return args;
}

function spawnFfmpeg(bin, args) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(bin, args, { windowsHide: true, env: process.env }); } catch (e) {
      resolve({ code: -1, err: String(e.message), child: null });
      return;
    }
    let tail = '';
    child.stderr.on('data', (d) => {
      const s = String(d);
      tail = (tail + s).slice(-4000);
      if (typeof args.onProgress === 'function') { /* placeholder, unused */ }
    });
    child.on('error', (e) => resolve({ code: -1, err: String(e.message), tail, child }));
    child.on('close', (code) => resolve({ code, err: null, tail, child }));
    resolve.stall = () => tail;
    spawnFfmpeg.last = child;
  });
}

/**
 * Build a proxy. Resolves with the FINAL state (ready or failed). Callers that
 * poll proxyInfo() still work; callers that await get a settled answer.
 */
function ensureProxy(file, ff, opts = {}) {
  const src = path.resolve(file);
  const p = proxyPathFor(src, opts);
  if (!p) return Promise.resolve({ exists: false, status: 'failed', error: 'source missing' });
  if (usable(p)) {
    const meta = { path: p, exists: true, status: 'ready', progress: 1 };
    index.set(src, meta);
    return Promise.resolve(meta);
  }
  const running = jobs.get(p);
  if (running && running.promise) return running.promise;

  const temp = `${p}.partial-${process.pid}`;
  const job = { status: 'running', progress: 0, out: p, startedAt: Date.now(), error: null, promise: null };
  jobs.set(p, job);

  const b = (ff && ff.locateBin) ? ff.locateBin() : { ffmpeg: 'ffmpeg' };
  const total = Number(opts.sourceDuration || 0);
  const height = clampHeight(opts.height);
  const fps = Math.max(12, Math.min(60, Math.round(opts.fps || 25)));

  const cleanupTemp = () => { try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch (e) { /* ignore */ } };
  const fail = (msg) => {
    job.status = 'failed';
    job.error = String(msg).slice(0, 400);
    cleanupTemp();
    try { if (usable(p) === false && fs.existsSync(p)) fs.unlinkSync(p); } catch (e) { /* ignore */ }
    return { path: p, exists: false, status: 'failed', error: job.error };
  };

  const runOnce = (useHw) => new Promise((resolve) => {
    let child;
    const args = buildArgs(src, temp, { height, fps, hw: useHw });
    try { child = spawn(b.ffmpeg, args, { windowsHide: true, env: process.env }); }
    catch (e) { resolve({ code: -1, err: String(e.message), tail: '' }); return; }
    let tail = '';
    job.kill = () => { try { child.kill('SIGKILL'); } catch (e) { /* ignore */ } };
    child.stderr.on('data', (d) => {
      const s = String(d);
      tail = (tail + s).slice(-4000);
      const m = s.match(/time=(\d+):(\d+):(\d+)/g);
      if (m && total) {
        const l = m[m.length - 1].split('=')[1].split(':');
        const secs = Number(l[0]) * 3600 + Number(l[1]) * 60 + Number(l[2]);
        job.progress = Math.min(0.99, secs / total);
      }
    });
    child.on('error', (e) => resolve({ code: -1, err: String(e.message), tail }));
    child.on('close', (code) => resolve({ code, err: null, tail }));
  });

  job.promise = (async () => {
    cleanupTemp();
    let r = await runOnce(true);
    /* a hwaccel failure is never fatal: redo the same job in software */
    if (r.code !== 0) { cleanupTemp(); r = await runOnce(false); }
    if (r.code === 0 && usable(temp)) {
      try { fs.renameSync(temp, p); } catch (e) { cleanupTemp(); return fail(`rename failed: ${e.message}`); }
      job.status = 'ready'; job.progress = 1;
      const meta = { path: p, exists: true, status: 'ready', progress: 1, bytes: fs.statSync(p).size };
      index.set(src, meta);
      return meta;
    }
    const why = (r.tail || '').split('\n').filter(Boolean).slice(-3).join(' ') || r.err || `exit ${r.code}`;
    return fail(`ffmpeg exit ${r.code}: ${why}`);
  })().finally(() => { setTimeout(() => jobs.delete(p), 30000); });

  return job.promise;
}

function proxyFor(file, opts) { return proxyInfo(file, opts); }

/** drop every cached proxy for one source (used before a forced rebuild) */
function clearForSource(file) {
  const k = keyFor(file);
  if (!k) return { removed: 0 };
  let n = 0;
  try {
    for (const f of fs.readdirSync(proxyDir())) {
      if (!f.startsWith(k.key)) continue;
      try { fs.unlinkSync(path.join(proxyDir(), f)); n += 1; } catch (e) { /* ignore */ }
    }
  } catch (e) { /* ignore */ }
  index.delete(path.resolve(file));
  return { removed: n };
}

function listProxies() {
  const dir = proxyDir();
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.mp4')); } catch (e) { /* ignore */ }
  let bytes = 0;
  for (const f of files) { try { bytes += fs.statSync(path.join(dir, f)).size; } catch (e) { /* ignore */ } }
  return { dir, count: files.length, bytes, running: [...jobs.values()].filter((j) => j.status === 'running').length };
}

function clearProxies() {
  const dir = proxyDir();
  let n = 0;
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.mp4') && !f.includes('.partial-')) continue;
      try { fs.unlinkSync(path.join(dir, f)); n += 1; } catch (e) { /* ignore */ }
    }
  } catch (e) { /* ignore */ }
  index.clear();
  return { removed: n };
}

module.exports = {
  needsProxy, ensureProxy, proxyInfo, proxyFor, proxyPathFor, resolveProxy, clearForSource,
  listProxies, clearProxies, proxyDir, keyFor, RISKY_CODECS, HEAVY_PIXELS, MIN_PROXY_BYTES,
};
