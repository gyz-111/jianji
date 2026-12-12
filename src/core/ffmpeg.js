'use strict';
/**
 * FFmpeg engine: probe / thumbnails / waveform / single-frame preview / export.
 *
 * Design notes
 *  - The whole timeline is compiled into ONE filter_complex graph:
 *      base color canvas -> per-clip overlay chain -> audio amix.
 *  - A source pad may only be consumed once, so every shared input is fanned out
 *    with split()/asplit() sized to its real consumer count.
 *  - Transitions are rendered as real alpha cross-dissolves by extending each
 *    neighbour's visible window by half the transition on both sides.
 *  - The graph is handed over with -filter_complex_script (temp file) so long
 *    graphs never hit the Windows command-line length limit.
 *  - Every spawn is execFile/spawn with an argv array — never a shell string.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile, spawn } = require('child_process');

const {
  round3, clamp, duration: projDuration, clipsAt, normalize, VIDEO_KINDS,
} = require('./project');

const VIDEO_EXT = new Set(['.mp4', '.mov', '.mkv', '.webm', '.avi', '.flv', '.wmv', '.m4v', '.ts', '.mpg', '.mpeg', '.3gp', '.vob', '.ogv']);
const AUDIO_EXT = new Set(['.mp3', '.wav', '.aac', '.m4a', '.flac', '.ogg', '.opus', '.wma', '.aiff', '.ape', '.ac3', '.amr']);
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.bmp', '.webp', '.tif', '.tiff', '.gif', '.avif', '.heic']);

const FONT_CANDIDATES = [
  'C:/Windows/Fonts/msyh.ttc', 'C:/Windows/Fonts/msyhbd.ttc', 'C:/Windows/Fonts/simhei.ttf',
  'C:/Windows/Fonts/simsun.ttc', 'C:/Windows/Fonts/arial.ttf', '/System/Library/Fonts/PingFang.ttc',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
];

const PROFILES = {
  'h264-source': { ext: 'mp4', codec: 'libx264', crf: 18, preset: 'medium', pix: 'yuv420p', acodec: 'aac', abitrate: '192k' },
  'h264-1080p': { ext: 'mp4', codec: 'libx264', crf: 18, preset: 'medium', pix: 'yuv420p', acodec: 'aac', abitrate: '192k', width: 1920, height: 1080 },
  'h264-720p': { ext: 'mp4', codec: 'libx264', crf: 20, preset: 'medium', pix: 'yuv420p', acodec: 'aac', abitrate: '160k', width: 1280, height: 720 },
  'h264-fast': { ext: 'mp4', codec: 'libx264', crf: 23, preset: 'veryfast', pix: 'yuv420p', acodec: 'aac', abitrate: '160k' },
  'h264-nvenc': { ext: 'mp4', codec: 'h264_nvenc', cq: 21, preset: 'p4', pix: 'yuv420p', acodec: 'aac', abitrate: '192k' },
  'h264-qsv': { ext: 'mp4', codec: 'h264_qsv', globalQuality: 21, preset: 'medium', pix: 'nv12', acodec: 'aac', abitrate: '192k' },
  'h264-amf': { ext: 'mp4', codec: 'h264_amf', quality: 'balanced', rc: 'cqp', qp: 21, pix: 'yuv420p', acodec: 'aac', abitrate: '192k' },
  'h265-4k': { ext: 'mp4', codec: 'libx265', crf: 22, preset: 'medium', pix: 'yuv420p', acodec: 'aac', abitrate: '192k', width: 3840, height: 2160 },
  'webm-vp9': { ext: 'webm', codec: 'libvpx-vp9', crf: 32, preset: 'good', pix: 'yuv420p', acodec: 'libopus', abitrate: '160k' },
  'prores': { ext: 'mov', codec: 'prores_ks', profile: 3, acodec: 'pcm_s16le' },
  'gif-preview': { ext: 'gif', fps: 12, codec: 'gif', noaudio: true },
  'mp3': { ext: 'mp3', audioOnly: true, acodec: 'libmp3lame', abitrate: '320k' },
  'wav': { ext: 'wav', audioOnly: true, acodec: 'pcm_s16le' },
};

let BIN = null;
let FONTS = null;

function locateBin() {
  if (BIN) return BIN;
  const here = __dirname;
  const roots = [
    process.env.YGCUT_FFMPEG_DIR,
    path.join(here, '..', '..', 'vendor', 'ffmpeg'),
    path.join(here, '..', '..', '..', 'vendor', 'ffmpeg'),
    path.join(process.resourcesPath || '', 'ffmpeg'),
    path.dirname(process.execPath) ? path.join(path.dirname(process.execPath), 'ffmpeg') : null,
  ].filter(Boolean);
  let ff = null; let fp = null;
  for (const r of roots) {
    const a = path.join(r, 'ffmpeg.exe'); const b = path.join(r, 'ffprobe.exe');
    if (!ff && fs.existsSync(a)) ff = a;
    if (!fp && fs.existsSync(b)) fp = b;
  }
  if (!ff || !fp) {
    try { execFileSyncSafe('ffmpeg', ['-version']); ff = ff || 'ffmpeg'; fp = fp || 'ffprobe'; } catch (e) { /* not on PATH */ }
  }
  if (!ff) {
    // optional: reuse an ffmpeg bundled with 剪映 (JianyingPro), set JIANYING_DIR to its folder
    const jy = process.env.JIANYING_DIR;
    if (jy && fs.existsSync(path.join(jy, 'ffmpeg.exe'))) ff = path.join(jy, 'ffmpeg.exe');
  }
  BIN = { ffmpeg: ff || 'ffmpeg', ffprobe: fp || 'ffprobe', bundled: !!(ff && ff !== 'ffmpeg') };
  return BIN;
}
function execFileSyncSafe(cmd, args) { require('child_process').execFileSync(cmd, args, { stdio: 'ignore' }); }

function findFont() {
  if (FONTS !== null) return FONTS;
  FONTS = FONT_CANDIDATES.find((f) => fs.existsSync(f)) || null;
  return FONTS;
}

/* ---- hardware encoder detection (cached; used to pick the fastest safe codec) ---- */
let ENCODERS = null;
function encoders() {
  if (ENCODERS) return ENCODERS;
  const b = locateBin();
  let out = '';
  try {
    const r = require('child_process').spawnSync(b.ffmpeg, ['-hide_banner', '-encoders'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    out = String(r.stdout || '');
  } catch (e) { out = ''; }
  const has = (name) => new RegExp(`^\\s*\\S+\\s+${name}\\s`, 'm').test(out);
  ENCODERS = {
    libx264: has('libx264'),
    libx265: has('libx265'),
    h264_nvenc: has('h264_nvenc'),
    h264_qsv: has('h264_qsv'),
    h264_amf: has('h264_amf'),
    hevc_nvenc: has('hevc_nvenc'),
    libvpx_vp9: has('libvpx-vp9'),
  };
  return ENCODERS;
}
/** fastest available H.264 profile name for this machine */
function bestH264Profile() {
  const e = encoders();
  if (e.h264_nvenc) return 'h264-nvenc';
  if (e.h264_qsv) return 'h264-qsv';
  if (e.h264_amf) return 'h264-amf';
  return 'h264-source';
}

/* ---------- escaping ---------- */
function q(v) { return `'${String(v).replace(/\\/g, '\\\\\\\\').replace(/'/g, "\\\\'")}'`; }
function opt(v) { return String(v).replace(/\\/g, '\\\\\\\\').replace(/:/g, '\\\\:').replace(/'/g, "\\\\'").replace(/\[/g, '\\[').replace(/\]/g, '\\]').replace(/,/g, '\\,'); }
function textOpt(v) {
  return String(v).replace(/\\/g, '\\\\\\\\').replace(/:/g, '\\\\:').replace(/'/g, "\\\\'")
    .replace(/\[/g, '\\[').replace(/\]/g, '\\]').replace(/%/g, '\\%').replace(/,/g, '\\,').replace(/;/g, '\\;');
}
function colorToHex(c) {
  const s = String(c == null ? '#ffffff' : c).trim();
  if (!s.startsWith('#')) return s.replace(/[^a-z0-9]/gi, '') || 'white';
  let h = s.slice(1);
  if (h.length === 3) h = h.split('').map((x) => x + x).join('');
  if (h.length === 4 || h.length === 8) h = h.slice(0, 6);
  if (!/^[0-9a-fA-F]{6}$/.test(h)) return 'white';
  return `0x${h}`;
}
function detectKind(file) {
  const e = path.extname(String(file || '')).toLowerCase();
  if (IMAGE_EXT.has(e)) return 'image';
  if (AUDIO_EXT.has(e)) return 'audio';
  return 'video';
}

/**
 * Does this clip contribute an audio stream? A video source without an audio
 * track must be excluded, otherwise ffmpeg fails to initialise `[i:a]` with
 * "matches no streams" and the whole export dies.
 */
function clipHasAudio(c) {
  if (!c || !c.source) return false;
  if (c.kind === 'audio') return true;
  if (c.kind !== 'video') return false;
  return c.sourceHasAudio !== false;
}

function run(bin, args, opts = {}) {
  const b = locateBin();
  const exe = bin === 'ffprobe' ? b.ffprobe : b.ffmpeg;
  return new Promise((resolve) => {
    const child = execFile(exe, args, {
      maxBuffer: opts.maxBuffer || 48 * 1024 * 1024, windowsHide: true, timeout: opts.timeout || 0, env: process.env,
    }, (err, stdout, stderr) => resolve({ err: err || null, stdout: stdout || '', stderr: String(stderr || '') }));
    if (opts.onStderr) child.stderr.on('data', (d) => { try { opts.onStderr(String(d)); } catch (e) { /* ignore */ } });
  });
}

/* ------------------------------------------------------------------ *
 *  probe
 * ------------------------------------------------------------------ */
async function probe(file) {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) throw new Error(`文件不存在: ${abs}`);
  const { err, stdout, stderr } = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', abs]);
  if (err) throw new Error(`ffprobe 失败: ${(stderr || err.message).split('\n').slice(-4).join(' ')}`);
  let j; try { j = JSON.parse(stdout || '{}'); } catch (e) { throw new Error('ffprobe 输出无法解析'); }
  const streams = j.streams || [];
  const isImgFile = IMAGE_EXT.has(path.extname(abs).toLowerCase());
  const v = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic))
    || (isImgFile ? streams.find((s) => s.codec_type === 'video') : null);
  const a = streams.find((s) => s.codec_type === 'audio');
  const rate = (r) => { const [x, y] = String(r || '0/0').split('/').map(Number); return y ? round3(x / y) : 0; };
  const fps = v ? (rate(v.avg_frame_rate) || rate(v.r_frame_rate) || 30) : 0;
  const dur = Number(j.format && j.format.duration) || Number(v && v.duration) || Number(a && a.duration) || 0;
  let kind;
  if (isImgFile && v) kind = 'image';
  else if (v) kind = 'video';
  else if (a) kind = 'audio';
  else kind = detectKind(abs);
  return {
    path: abs, name: path.basename(abs), kind,
    width: v ? Number(v.width) || 0 : 0,
    height: v ? Number(v.height) || 0 : 0,
    fps: kind === 'image' ? 0 : fps,
    duration: kind === 'image' ? 0 : round3(dur),
    hasAudio: !!a, audioChannels: a ? Number(a.channels) || 0 : 0, sampleRate: a ? Number(a.sample_rate) || 0 : 0,
    size: Number(j.format && j.format.size) || fs.statSync(abs).size,
    format: (j.format && j.format.format_name) || '', bitrate: Number(j.format && j.format.bit_rate) || 0,
    videoCodec: v ? String(v.codec_name || '') : '',
    audioCodec: a ? String(a.codec_name || '') : '',
    pixFmt: v ? String(v.pix_fmt || '') : '',
    colorSpace: v ? String(v.color_space || '') : '',
    streams: streams.map((s) => ({ type: s.codec_type, codec: s.codec_name, w: s.width, h: s.height })),
  };
}

/* ------------------------------------------------------------------ *
 *  filter helpers
 * ------------------------------------------------------------------ */
function fxChain(clip) {
  const f = [];
  for (const ef of clip.effects || []) {
    const p = ef.params || {};
    switch (ef.type) {
      case 'brightness': f.push(`eq=brightness=${clamp(num(p.amount, 0), -1, 1).toFixed(3)}`); break;
      case 'contrast': f.push(`eq=contrast=${clamp(1 + num(p.amount, 0), 0.01, 4).toFixed(3)}`); break;
      case 'saturation': f.push(`eq=saturation=${clamp(1 + num(p.amount, 0), 0, 5).toFixed(3)}`); break;
      case 'exposure': f.push(`eq=exposure=${clamp(num(p.amount, 0), -3, 3).toFixed(3)}`); break;
      case 'gamma': f.push(`eq=gamma=${clamp(num(p.amount, 1), 0.01, 10).toFixed(3)}`); break;
      case 'temperature': { const t = clamp(num(p.amount, 0), -100, 100) / 100; f.push(`colorbalance=rs=${(t * .3).toFixed(3)}:bs=${(-t * .3).toFixed(3)}:rm=${(t * .2).toFixed(3)}:bm=${(-t * .2).toFixed(3)}`); break; }
      case 'sharpen': f.push(`unsharp=5:5:${clamp(num(p.amount, .3), 0, 3).toFixed(2)}:5:5:0`); break;
      case 'blur': f.push(`gblur=sigma=${clamp(num(p.radius, 6), .1, 200).toFixed(2)}`); break;
      case 'grayscale': f.push('hue=s=0'); break;
      case 'sepia': f.push('colorchannelmixer=.393:.769:.189:0:.349:.686:.168:0:.272:.534:.131'); break;
      case 'invert': f.push('negate'); break;
      case 'vignette': f.push(`vignette=angle=${clamp(num(p.angle, Math.PI / 4), .01, 1.57).toFixed(3)}`); break;
      case 'noise': f.push(`noise=alls=${Math.round(clamp(num(p.amount, .05), 0, 1) * 100)}:allf=t`); break;
      case 'mirror': f.push((p.axis || 'horizontal') === 'vertical' ? 'vflip' : 'hflip'); break;
      case 'glow': f.push('gblur=sigma=10', 'unsharp=7:7:1.2'); break;
      case 'posterize': f.push("lutrgb=r='trunc(val/64)*64':g='trunc(val/64)*64':b='trunc(val/64)*64'"); break;
      case 'chroma': f.push('chromakey=0x00FF00:0.16:0.06'); break;
      case 'stabilize': { const s = clamp(num(p.strength, 6), 1, 10); const r = clamp(Math.round((s * 4) / 16) * 16, 16, 128); f.push(`deshake=rx=${r}:ry=${r}:blocksize=8`); break; }
      default: break;
    }
  }
  return f;
}
function afxChain(clip) {
  const f = [];
  for (const ef of clip.effects || []) {
    if (ef.type === 'noiseReduce') f.push(`afftdn=nr=${clamp(num((ef.params || {}).nr, 12), 0, 40)}`);
    if (ef.type === 'volume') f.push(`volume=${clamp(num((ef.params || {}).amount, 1), 0, 4)}`);
  }
  return f;
}
function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }

function drawTextFilter(text, W0, H0, scale, W, H) {
  const custom = text.font && fs.existsSync(String(text.font)) ? String(text.font) : null;
  const font = custom || findFont();
  const fs = Math.max(6, Math.round(num(text.fontSize, 64) * scale));
  const x = num(text.x, W0 / 2) * scale; const y = num(text.y, H0 / 2) * scale;
  const parts = [];
  if (font) parts.push(`fontfile=${q(font)}`); else parts.push('font=Sans');
  parts.push(`text=${q(textOpt(text.content || ''))}`);
  parts.push(`fontsize=${fs}`);
  parts.push(`fontcolor=${colorToHex(text.color || '#ffffff')}`);
  parts.push(`line_spacing=${Math.round(fs * 0.18)}`);
  if (text.align === 'left') parts.push(`x=${Math.max(0, Math.round(x - W / 2))}`);
  else if (text.align === 'right') parts.push(`x=w-text_w-${Math.max(0, Math.round(W / 2 - x))}`);
  else parts.push(`x=(w-text_w)/2+${Math.round(x - W / 2)}`);
  parts.push(`y=(h-text_h)/2+${Math.round(y - H / 2)}`);
  if (text.stroke && text.stroke.width) {
    parts.push(`borderw=${Math.max(1, Math.round(num(text.stroke.width, 2) * scale))}`);
    parts.push(`bordercolor=${colorToHex(text.stroke.color || '#000000')}`);
  }
  if (text.bg) {
    parts.push('box=1', `boxcolor=${colorToHex(text.bg.color || '#000000')}@${clamp(num(text.bg.opacity, .5), 0, 1).toFixed(2)}`, `boxborderw=${Math.round(num(text.bg.pad, 14) * scale)}`);
  }
  return `drawtext=${parts.join(':')}`;
}

/* ------------------------------------------------------------------ *
 *  graph compiler
 * ------------------------------------------------------------------ */
function buildGraph(project, opts = {}) {
  const p = project;
  const wantVideo = !opts.audioOnly;
  const wantAudio = !opts.noaudio;
  normalize(p);
  const scale = opts.scale || 1;
  const W = Math.max(2, Math.round(p.width * scale / 2) * 2);
  const H = Math.max(2, Math.round(p.height * scale / 2) * 2);
  const fps = opts.fps || p.fps;
  const total = Math.max(0.1, round3(projDuration(p) || 1));

  const inputs = [];       // [{file, preArgs}]
  const byPath = new Map(); // file -> index (shared media)
  const consumers = new Map(); // index -> count (video)
  const aconsumers = new Map();

  function mediaInput(file) {
    const abs = path.resolve(file);
    if (byPath.has(abs)) return byPath.get(abs);
    const i = inputs.length;
    inputs.push({ file: abs, args: [] });
    byPath.set(abs, i);
    return i;
  }
  function imageInput(file, dur) {
    const abs = path.resolve(file);
    const i = inputs.length;
    inputs.push({ file: abs, args: ['-loop', '1', '-framerate', String(fps), '-t', round3(dur).toFixed(3)] });
    byPath.set(`${abs}#img#${i}`, i);
    return i;
  }

  const visual = [];
  for (const tr of p.tracks.filter((t) => t.kind === 'video' && !t.hidden).sort((a, b) => a.index - b.index)) {
    for (const c of tr.clips.filter((x) => VIDEO_KINDS.has(x.kind))) visual.push({ c, tr });
  }
  // pre-assign transition overlap windows
  const trackClipOrder = new Map();
  for (const tr of p.tracks) trackClipOrder.set(tr.id, tr.clips.slice().sort((a, b) => a.start - b.start));
  const overlapOf = new Map();
  for (const tr of p.tracks) {
    const arr = trackClipOrder.get(tr.id);
    for (let i = 0; i < arr.length - 1; i += 1) {
      const A = arr[i]; const B = arr[i + 1];
      if (!A.transitionOut) continue;
      const d = clamp(num(A.transitionOut.duration, 0.5), 0.04, Math.min(A.duration, B.duration) * 0.9);
      overlapOf.set(A.id, { tail: d / 2, head: 0, type: A.transitionOut.type });
      const prev = overlapOf.get(B.id) || { tail: 0, head: 0, type: A.transitionOut.type };
      prev.head = d / 2; prev.type = prev.type || A.transitionOut.type;
      overlapOf.set(B.id, prev);
    }
  }

  if (wantVideo) for (const { c, tr } of visual) { if (c.source && (c.kind === 'video' || c.kind === 'audio')) { const i = mediaInput(c.source); consumers.set(i, (consumers.get(i) || 0) + 1); } }
  if (wantAudio) {
    for (const tr of p.tracks) {
      if (tr.muted) continue;
      for (const c of tr.clips) { if (!c.muted && clipHasAudio(c)) { const i = mediaInput(c.source); aconsumers.set(i, (aconsumers.get(i) || 0) + 1); } }
    }
  }

  const graph = [];
  // fan-out pads
  const vPad = new Map();
  for (const [i, n] of consumers) {
    if (n <= 1) continue;
    graph.push(`[${i}:v]split=${n}${Array.from({ length: n }, (_, k) => `[v${i}_${k}]`).join('')}`);
    vPad.set(i, Array.from({ length: n }, (_, k) => `v${i}_${k}`));
  }
  const aPad = new Map();
  for (const [i, n] of aconsumers) {
    if (n <= 1) continue;
    graph.push(`[${i}:a]asplit=${n}${Array.from({ length: n }, (_, k) => `[a${i}_${k}]`).join('')}`);
    aPad.set(i, Array.from({ length: n }, (_, k) => `a${i}_${k}`));
  }
  const vCursor = new Map(); const aCursor = new Map();
  function takeV(i) {
    if (vPad.has(i)) { const k = vCursor.get(i) || 0; vCursor.set(i, k + 1); return `[${vPad.get(i)[k]}]`; }
    return `[${i}:v]`;
  }
  function takeA(i) {
    if (aPad.has(i)) { const k = aCursor.get(i) || 0; aCursor.set(i, k + 1); return `[${aPad.get(i)[k]}]`; }
    return `[${i}:a]`;
  }

  if (wantVideo) graph.push(`color=c=${opt(p.background || '#000000')}:s=${W}x${H}:r=${fps}:d=${total.toFixed(3)}[base]`);
  let cur = 'base';
  let n = 0;

  for (const { c, tr } of wantVideo ? visual : []) {
    const ov = overlapOf.get(c.id) || { tail: 0, head: 0 };
    const dur = round3(Math.max(0.04, c.duration + ov.tail + ov.head));
    const cid = `x${n}`; const out = `n${n}`; n += 1;
    let head = '';                    // "[pad]" label consumed by the first filter
    const chain = [];                 // filters joined with ','
    const push = (f) => chain.push(f);

    if (c.kind === 'text') {
      push(`color=c=black@0:s=${W}x${H}:r=${fps}:d=${dur.toFixed(3)}`);
      push('format=yuva420p');
      push(drawTextFilter(c.text || {}, p.width, p.height, scale, W, H));
    } else if (c.kind === 'image' || c.kind === 'sticker') {
      if (!c.source) {
        // solid colour card (e.g. preset.intro background)
        push(`color=c=${opt(c.color || p.background || '#000000')}:s=${W}x${H}:r=${fps}:d=${dur.toFixed(3)}`);
        push('format=yuva420p');
      } else {
        const i = imageInput(c.source, dur);
        head = `[${i}:v]`;
        push(`scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos`);
        push(`pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black@0`, 'format=yuva420p');
      }
    } else {
      if (!c.source) continue;
      const i = mediaInput(c.source);
      const srcDur = c.sourceDuration || 0;
      const sp = clamp(num(c.speed, 1), 0.05, 100);
      const needSrc = dur * sp;
      const st = clamp(num(c.in, 0), 0, Math.max(0, srcDur ? srcDur - 0.01 : needSrc));
      const en = srcDur ? Math.min(srcDur, st + needSrc) : st + needSrc;
      head = takeV(i);
      push(`trim=start=${st.toFixed(3)}:end=${Math.max(st + 0.04, en).toFixed(3)}`, 'setpts=PTS-STARTPTS');
      if (sp !== 1) push(`setpts=PTS/${sp.toFixed(4)}`);
      if (c.reverse) push('reverse');
      push(`fps=${fps}`, 'format=yuva420p');
      const sw = c.sourceWidth > 0 ? c.sourceWidth : p.width;
      const sh = c.sourceHeight > 0 ? c.sourceHeight : p.height;
      const sc = clamp(num((c.transform || {}).scale, 1), 0.01, 20) * Math.min(W / sw, H / sh);
      push(`scale=${Math.max(2, Math.round(sw * sc / 2) * 2)}:${Math.max(2, Math.round(sh * sc / 2) * 2)}`);
    }

    const trf = c.transform || {};
    if (trf.flip) push('hflip');
    if (num(trf.rotation, 0)) push(`rotate=${(num(trf.rotation, 0) * Math.PI / 180).toFixed(5)}:c=none:ow=2*trunc(hypot(iw,ih)/2):oh=2*trunc(hypot(iw,ih)/2)`, 'format=yuva420p');
    chain.push(...fxChain(c));

    const fade = c.fade || {};
    if (fade.in && fade.in > 0.01) push(`fade=t=in:st=${ov.head.toFixed(3)}:d=${round3(fade.in).toFixed(3)}:alpha=1`);
    else if (ov.head > 0) push(`fade=t=in:st=0:d=${round3(ov.head * 2).toFixed(3)}:alpha=1`);
    if (ov.tail > 0) push(`fade=t=out:st=${(dur - ov.tail * 2).toFixed(3)}:d=${round3(ov.tail * 2).toFixed(3)}:alpha=1`);
    if (fade.out && fade.out > 0.01) push(`fade=t=out:st=${(dur - fade.out - ov.tail).toFixed(3)}:d=${round3(fade.out).toFixed(3)}:alpha=1`);
    if (num(c.opacity, 1) < 1) push(`colorchannelmixer=aa=${clamp(num(c.opacity, 1), 0, 1).toFixed(3)}`);
    push('format=yuva420p', 'setpts=PTS-STARTPTS');

    // Pad this layer with transparent frames so it spans the WHOLE timeline.
    // Without this, overlay hits EOF as soon as a clip ends and every later
    // layer on the stack silently disappears.
    const lead = Math.max(0, round3(c.start - ov.head));
    const trail = Math.max(0, round3(total - (c.start + c.duration + ov.tail)));
    const pad = [];
    if (lead > 0.001) pad.push(`start_mode=add:start_duration=${lead.toFixed(3)}`);
    if (trail > 0.001) pad.push(`stop_mode=add:stop_duration=${trail.toFixed(3)}`);
    if (pad.length) push(`tpad=${pad.join(':')}:color=black@0`);
    push(`fps=${fps}`, 'format=yuva420p');

    graph.push(`${head}${chain.join(',')}[${cid}]`);
    const ox = Math.round(num(trf.x, 0) * scale); const oy = Math.round(num(trf.y, 0) * scale);
    graph.push(`[${cur}][${cid}]overlay=x='(W-w)/2+${ox}':y='(H-h)/2+${oy}':eof_action=pass:eval=frame[${out}]`);
    cur = out;
  }
  if (wantVideo) graph.push(`[${cur}]fps=${fps},format=yuv420p,setsar=1[vout]`);

  // audio
  const chains = [];
  let ai = 0;
  for (const tr of wantAudio ? p.tracks : []) {
    if (tr.muted) continue;
    for (const c of tr.clips.slice().sort((a, b) => a.start - b.start)) {
      if (!clipHasAudio(c) || c.muted) continue;
      const sp = clamp(num(c.speed, 1), 0.05, 100);
      const srcDur = c.sourceDuration || 0;
      const st = clamp(num(c.in, 0), 0, Math.max(0, srcDur ? srcDur - 0.01 : c.duration * sp));
      const en = srcDur ? Math.min(srcDur, st + c.duration * sp) : st + c.duration * sp;
      const id = `aa${ai}`; ai += 1;
      const f = [`${takeA(mediaInput(c.source))}atrim=start=${st.toFixed(3)}:end=${Math.max(st + 0.02, en).toFixed(3)}`, 'asetpts=PTS-STARTPTS'];
      if (sp !== 1) {
        const tempo = []; let s = sp;
        while (s > 2) { tempo.push('atempo=2.0'); s /= 2; }
        while (s < 0.5) { tempo.push('atempo=0.5'); s *= 2; }
        tempo.push(`atempo=${s.toFixed(4)}`);
        f.push(tempo.join(','));
      }
      if (c.reverse) f.push('areverse');
      f.push(`volume=${(clamp(num(c.volume, 1), 0, 4) * clamp(num(tr.volume, 1), 0, 4)).toFixed(3)}`);
      f.push(...afxChain(c));
      if (c.fade && c.fade.in > 0.01) f.push(`afade=t=in:st=0:d=${round3(c.fade.in).toFixed(3)}`);
      if (c.fade && c.fade.out > 0.01) f.push(`afade=t=out:st=${Math.max(0, c.duration - c.fade.out).toFixed(3)}:d=${round3(c.fade.out).toFixed(3)}`);
      f.push('aformat=sample_fmts=fltp:channel_layouts=stereo:sample_rates=48000');
      graph.push(`${f.join(',')}[${id}]`);
      const ms = Math.max(0, Math.round(c.start * 1000));
      graph.push(`[${id}]adelay=${ms}|${ms}[${id}_d]`);
      chains.push(`${id}_d`);
    }
  }
  if (wantAudio) {
    if (chains.length) {
      graph.push(`${chains.map((l) => `[${l}]`).join('')}amix=inputs=${chains.length}:duration=longest:dropout_transition=0:normalize=0,volume=${clamp(num(p.master.volume, 1), 0, 4).toFixed(3)},alimiter=limit=0.95,apad,atrim=0:${total.toFixed(3)}[aout]`);
    } else {
      graph.push(`anullsrc=channel_layout=stereo:sample_rate=48000,atrim=0:${total.toFixed(3)}[aout]`);
    }
  }

  return { graph, inputs, total, W, H, fps, mapV: '[vout]', mapA: '[aout]' };
}

function writeScript(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ygcut-'));
  const file = path.join(dir, 'graph.txt');
  fs.writeFileSync(file, lines.join(';\n') + '\n', 'utf8');
  return file;
}
function cleanup(dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ } }

function inputArgs(inputs) {
  const args = [];
  for (const i of inputs) { args.push(...(i.args || []), '-i', i.file); }
  return args;
}

/* ------------------------------------------------------------------ *
 *  preview (fast single frame)
 * ------------------------------------------------------------------ */
async function previewFrame(project, t, opts = {}) {
  const p = JSON.parse(JSON.stringify(project));
  normalize(p);
  const total = Math.max(0.1, projDuration(p) || 1);
  const time = clamp(num(t, 0), 0, total);
  const scale = opts.scale || 0.5;
  const W = Math.max(2, Math.round(p.width * scale / 2) * 2);
  const out = path.join(os.tmpdir(), `ygcut-p-${Date.now()}-${Math.floor(Math.random() * 1e6)}.png`);
  const top = clipsAt(p, time, ['video', 'image', 'sticker', 'text']).filter((x) => x.track.kind === 'video' && !x.track.hidden);

  // fast path: a plain video clip with no visual treatment on the top track
  const topmost = top[top.length - 1];
  if (topmost && topmost.clip.kind === 'video' && topmost.clip.source && fs.existsSync(topmost.clip.source)
    && !(topmost.clip.effects || []).length && !topmost.clip.reverse && topmost.clip.fade.in < 0.01 && topmost.clip.fade.out < 0.01
    && num(topmost.clip.opacity, 1) >= 0.999 && !topmost.clip.transform.rotation) {
    const c = topmost.clip;
    const local = num(c.in, 0) + topmost.local * num(c.speed, 1);
    const vf = `scale=${W}:-2${c.transform.flip ? ',hflip' : ''}${c.transform.scale && c.transform.scale !== 1 ? `,scale=trunc(iw*${clamp(c.transform.scale, .05, 4).toFixed(3)})/2*2` : ''}`;
    const r = await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-ss', Math.max(0, local).toFixed(3), '-i', c.source, '-frames:v', '1', '-vf', vf, '-y', out], { timeout: 12000 });
    if (!r.err && fs.existsSync(out)) {
      const buf = fs.readFileSync(out); try { fs.unlinkSync(out); } catch (e) { /* ignore */ }
      return { dataUrl: `data:image/png;base64,${buf.toString('base64')}`, time, mode: 'fast', width: W };
    }
  }

  const built = buildGraph(p, { scale, fps: Math.min(p.fps, 30), noaudio: true });
  const script = writeScript(built.graph);
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...inputArgs(built.inputs),
    '-filter_complex_script', script, '-map', built.mapV, '-ss', time.toFixed(3), '-frames:v', '1', '-y', out], { timeout: 20000 });
  cleanup(path.dirname(script));
  if (!fs.existsSync(out)) return { error: 'preview failed', time };
  const buf = fs.readFileSync(out);
  try { fs.unlinkSync(out); } catch (e) { /* ignore */ }
  return { dataUrl: `data:image/png;base64,${buf.toString('base64')}`, time, mode: 'graph', width: built.W, height: built.H };
}

/* ------------------------------------------------------------------ *
 *  export
 * ------------------------------------------------------------------ */
const exportJobs = new Map();

async function exportVideo(project, opts = {}) {
  const p = JSON.parse(JSON.stringify(project));
  normalize(p);
  const name = opts.profile === 'auto' || opts.profile == null ? bestH264Profile() : opts.profile;
  const profile = PROFILES[name];
  if (!profile) throw new Error(`未知导出预设 ${name}，可选: ${Object.keys(PROFILES).join(', ')}`);
  const outPath = path.resolve(opts.output || path.join(os.homedir(), 'Desktop', `${(p.name || 'export').replace(/[^\w\u4e00-\u9fa5.-]/g, '_')}.${profile.ext}`));
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  let scale = 1;
  if (opts.width || profile.width) scale = Math.min((opts.width || profile.width) / p.width, (opts.height || profile.height) / p.height);
  const built = buildGraph(p, { scale, fps: opts.fps || p.fps || 30, audioOnly: !!profile.audioOnly, noaudio: !!profile.noaudio });
  const script = writeScript(built.graph);

  const args = ['-hide_banner', '-loglevel', 'error', '-stats', '-y', ...inputArgs(built.inputs), '-filter_complex_script', script];
  let mapV = built.mapV;
  if (profile.codec === 'gif') {
    // the palette pass must live inside the complex graph (no -vf on a mapped filter output)
    const gifFps = profile.fps || 12;
    const gw = Math.max(2, Math.round(built.W / 2) * 2);
    built.graph.push('[vout]fps=' + gifFps + ',scale=' + gw + ':-1:flags=lanczos,split[pa][pb]');
    built.graph.push('[pa]palettegen=stats_mode=full[pg]');
    built.graph.push('[pb][pg]paletteuse=dither=bayer:bayer_scale=4[vout2]');
    fs.writeFileSync(script, built.graph.join(';\n') + '\n', 'utf8');
    mapV = '[vout2]';
  }
  if (!profile.audioOnly) args.push('-map', mapV);
  if (!profile.noaudio && !profile.audioOnly) args.push('-map', built.mapA);
  if (profile.audioOnly) { args.push('-map', built.mapA, '-vn'); }
  else {
    if (profile.codec !== 'gif') args.push('-r', String(opts.fps || p.fps), '-pix_fmt', profile.pix || 'yuv420p');
    args.push('-c:v', profile.codec);
    if (profile.crf != null) { args.push('-crf', String(profile.crf), '-preset', profile.preset || 'medium'); }
    if (profile.cq != null) { args.push('-rc', 'vbr', '-cq', String(profile.cq), '-preset', profile.preset || 'p4'); }
    if (profile.globalQuality != null) { args.push('-global_quality', String(profile.globalQuality), '-preset', profile.preset || 'medium'); }
    if (profile.rc != null) { args.push('-rc', profile.rc); }
    if (profile.qp != null) { args.push('-qp_i', String(profile.qp), '-qp_p', String(profile.qp)); }
    if (profile.quality) args.push('-quality', profile.quality);
    if (profile.profile != null) args.push('-profile:v', String(profile.profile));
    if (profile.bitrate) args.push('-b:v', String(profile.bitrate));
  }
  if (!profile.noaudio) {
    args.push('-c:a', profile.acodec || 'aac');
    if (profile.abitrate) args.push('-b:a', profile.abitrate);
    args.push('-ar', '48000', '-ac', '2');
  }
  if (['mp4', 'mov', 'webm'].includes(profile.ext)) args.push('-movflags', '+faststart');
  // optional time range (export.gif): output-side seek keeps the filter graph intact
  const from = Math.max(0, Number(opts.from) || 0);
  const to = opts.to != null ? Number(opts.to) : null;
  if (to != null && to > from) args.push('-ss', String(from), '-t', String(to - from));
  args.push(outPath);

  const jobId = opts.jobId || `exp_${Date.now().toString(36)}`;
  const job = { id: jobId, status: 'running', progress: 0, total: built.total, output: outPath, startedAt: Date.now(), log: [] };
  exportJobs.set(jobId, job);
  const b = locateBin();

  return await new Promise((resolve) => {
    let child;
    try { child = spawn(b.ffmpeg, args, { windowsHide: true, env: process.env }); }
    catch (e) { job.status = 'failed'; job.error = String(e.message); cleanup(path.dirname(script)); resolve(snapshot(job)); return; }
    child.stderr.on('data', (d) => {
      const s = String(d);
      const m = s.match(/time=(\d+):(\d+):(\d+)\.(\d+)/g);
      if (m) { const l = m[m.length - 1].split('=')[1].split(':'); job.progress = clamp(built.total ? (Number(l[0]) * 3600 + Number(l[1]) * 60 + Number(l[2])) / built.total : 0, 0, 0.999); }
      if (job.log.length < 500) { const last = s.trim().split('\n').slice(-2).join(' '); if (last) job.log.push(last); }
    });
    child.on('error', (e) => { job.status = 'failed'; job.error = String(e.message); cleanup(path.dirname(script)); resolve(snapshot(job)); });
    child.on('close', (code) => {
      cleanup(path.dirname(script));
      if (code === 0 && fs.existsSync(outPath)) {
        job.status = 'done'; job.progress = 1; job.bytes = fs.statSync(outPath).size; job.finishedAt = Date.now();
      } else { job.status = 'failed'; job.error = `ffmpeg 退出码 ${code}`; job.tail = (job.log.slice(-20).join('\n') || '无输出').slice(-4000); }
      resolve(snapshot(job));
    });
    job.kill = () => { try { child.kill('SIGKILL'); } catch (e) { /* ignore */ } };
  });
}
function snapshot(j) { return { id: j.id, status: j.status, progress: round3(j.progress), total: j.total, output: j.output, bytes: j.bytes || 0, error: j.error || null, tail: j.tail || null }; }
function exportStatus(id) { const j = exportJobs.get(id); return j ? snapshot(j) : { id, status: 'unknown' }; }
function exportList() { return [...exportJobs.values()].map(snapshot); }
function exportCancel(id) { const j = exportJobs.get(id); if (!j) return { cancelled: false }; if (j.kill) j.kill(); j.status = 'cancelled'; return { cancelled: true }; }

/* ------------------------------------------------------------------ *
 *  assets: thumbnails / waveform / loudness
 * ------------------------------------------------------------------ */
/**
 * Thumbnail strip for the timeline.
 *
 * Big/HEVC sources are slow to seek, so we add two accelerators:
 *   - `-skip_frame nokey` decoding, which lets the demuxer jump keyframe to
 *     keyframe instead of decoding every intermediate frame
 *   - downscale BEFORE the fps filter so the scaler never sees 4K frames
 * A 4K HEVC 80s clip drops from ~21s to a couple of seconds this way.
 */
async function thumbnails(file, count = 24, opts = {}) {
  const abs = path.resolve(file);
  const info = await probe(abs);
  const n = clamp(Math.round(num(count, 16)), 1, 120);
  if (info.kind === 'audio') return { kind: 'audio', count: 0, frames: [], duration: info.duration };
  const w = Math.max(60, Math.round(num(opts.width, 180)));
  if (info.kind === 'image') {
    const out = path.join(os.tmpdir(), `ygcut-t-${Date.now()}.jpg`);
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', abs, '-vf', `scale=${w}:-2`, '-frames:v', '1', '-q:v', '4', '-y', out], { timeout: 15000 });
    const frames = fs.existsSync(out) ? [`data:image/jpeg;base64,${fs.readFileSync(out).toString('base64')}`] : [];
    try { fs.unlinkSync(out); } catch (e) { /* ignore */ }
    return { kind: 'image', count: frames.length, frames, duration: 0, width: info.width, height: info.height };
  }
  const dur = info.duration || 1;
  const px = (info.width || 0) * (info.height || 0);
  const heavy = px > 1920 * 1080;

  // downscale first, then pick frames: cheap for 4K, identical result visually
  const chain = heavy
    ? `scale=${w}:-2:flags=bilinear,fps=${(n / dur).toFixed(6)}`
    : `fps=${(n / dur).toFixed(6)},scale=${w}:-2`;

  let frames = await grabFrames(abs, chain, n, heavy);
  if (!frames.length) frames = await grabFrames(abs, `fps=${(n / dur).toFixed(6)},scale=${w}:-2`, n, false);
  return { kind: info.kind, count: frames.length, frames, duration: dur, width: info.width, height: info.height };
}

async function grabFrames(abs, vf, n, useSkipFrame) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ygcut-th-'));
  const args = ['-hide_banner', '-loglevel', 'error'];
  if (useSkipFrame) args.push('-skip_frame', 'nokey');
  args.push('-i', abs, '-an', '-sn', '-vf', vf, '-q:v', '5', '-frames:v', String(n), '-vsync', '0',
    path.join(dir, 't_%03d.jpg'));
  await run('ffmpeg', args, { timeout: 120000 });
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jpg')).sort(); } catch (e) { /* ignore */ }
  const frames = files.map((f) => `data:image/jpeg;base64,${fs.readFileSync(path.join(dir, f)).toString('base64')}`);
  cleanup(dir);
  return frames;
}

async function waveform(file, opts = {}) {
  const abs = path.resolve(file);
  const info = await probe(abs);
  if (info.kind === 'image') return { available: false, reason: 'image' };
  if (!info.hasAudio) return { available: false, reason: 'no audio stream' };
  const w = clamp(num(opts.width, 900), 100, 4000); const h = clamp(num(opts.height, 110), 24, 600);
  const out = path.join(os.tmpdir(), `ygcut-w-${Date.now()}.png`);
  const dl = info.duration > 0 ? ['-t', String(Math.min(info.duration, 900))] : [];
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...dl, '-i', abs,
    '-filter_complex', `aformat=channel_layouts=stereo,showwavespic=s=${w}x${h}:split_channels=1:colors=0x4cc9f0|0xf72585`, '-y', out], { timeout: 90000 });
  if (!fs.existsSync(out)) return { available: false, reason: 'render failed' };
  const b64 = fs.readFileSync(out).toString('base64');
  try { fs.unlinkSync(out); } catch (e) { /* ignore */ }
  return { available: true, dataUrl: `data:image/png;base64,${b64}`, duration: info.duration };
}

async function loudness(file) {
  const abs = path.resolve(file);
  const { stderr } = await run('ffmpeg', ['-hide_banner', '-nostats', '-i', abs, '-af', 'ebur128=peak=true', '-f', 'null', '-'], { timeout: 180000 });
  const pick = (re) => { const all = [...String(stderr).matchAll(re)]; return all.length ? Number(all[all.length - 1][1]) : null; };
  return {
    integrated: pick(/I:\s+(-?[\d.]+)\s+LUFS/g),
    lra: pick(/LRA:\s+(-?[\d.]+)\s+LU/g),
    peak: pick(/Peak:\s+(-?[\d.]+)\s+dBFS/g),
  };
}

module.exports = {
  probe, thumbnails, waveform, loudness, previewFrame,
  exportVideo, exportStatus, exportList, exportCancel,
  buildGraph, locateBin, findFont, PROFILES, VIDEO_EXT, AUDIO_EXT, IMAGE_EXT, detectKind,
  encoders, bestH264Profile,
};
