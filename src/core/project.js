'use strict';
/**
 * YGCut project model.
 * Pure JS — no Electron imports, so the same model drives GUI, RPC and CLI.
 *
 * Time unit: seconds (float). All coordinates in project pixel space.
 */

const VIDEO_KINDS = new Set(['video', 'image', 'text', 'sticker']);

let seq = 0;
function uid(prefix) {
  seq += 1;
  return `${prefix}_${Date.now().toString(36)}${seq.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

const DEFAULT_FX_PARAM = {
  brightness: { amount: 0 },      // -1..1
  contrast: { amount: 0 },        // -1..1
  saturation: { amount: 0 },      // -1..1
  exposure: { amount: 0 },
  gamma: { amount: 1 },
  temperature: { amount: 0 },     // -100..100 (warm/cool)
  sharpen: { amount: 0.3 },
  blur: { radius: 6 },
  grayscale: {},
  sepia: {},
  invert: {},
  vignette: { angle: Math.PI / 4 },
  noise: { amount: 0.05 },
  mirror: { axis: 'horizontal' },
  glow: {},
  posterize: {},
  chroma: {},
  stabilize: { strength: 6 },
  noiseReduce: { nr: 12 },
};

/** canonical effect type lookup: accepts `noiseReduce` / `noise_reduce` / `noisereduce` */
const FX_CANON = (() => {
  const m = new Map();
  for (const k of Object.keys(DEFAULT_FX_PARAM)) {
    m.set(k, k);
    m.set(k.toLowerCase(), k);
    m.set(k.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase(), k);
    m.set(k.replace(/_/g, '').toLowerCase(), k);
  }
  return m;
})();

const TRANSITIONS = [
  'fade', 'wipeleft', 'wiperight', 'wipeup', 'wipedown',
  'slideleft', 'slideright', 'smoothleft', 'smoothright',
  'circleopen', 'circleclose', 'radial', 'dissolve', 'pixelize', 'hlslice',
];

function emptyClip(over = {}) {
  return {
    id: uid('clip'),
    kind: 'video',
    name: '',
    trackId: null,
    source: null,
    start: 0,
    duration: 2,
    in: 0,
    out: 2,
    speed: 1,
    volume: 1,
    opacity: 1,
    muted: false,
    reverse: false,
    locked: false,
    fade: { in: 0, out: 0 },
    transform: { x: 0, y: 0, scale: 1, rotation: 0, flip: false },
    effects: [],
    transitionOut: null, // {type, duration}
    text: null,          // {content,fontSize,color,font,align,x,y,bg,stroke}
    color: null,         // solid colour card (image clip without source)
    createdAt: Date.now(),
    ...over,
  };
}

function newProject(opts = {}) {
  const p = {
    version: 1,
    name: opts.name || 'Untitled Project',
    fps: opts.fps || 30,
    width: opts.width || 1920,
    height: opts.height || 1080,
    background: opts.background || '#000000',
    master: { volume: 1 },
    tracks: [],
    markers: [],
    notes: '',
    path: opts.path || null,
    revision: 0,
    updatedAt: Date.now(),
  };
  p.tracks.push({
    id: uid('V'), kind: 'video', name: 'Video 1', index: 0,
    hidden: false, locked: false, muted: false, volume: 1, clips: [],
  });
  p.tracks.push({
    id: uid('A'), kind: 'audio', name: 'Audio 1', index: 1,
    hidden: false, locked: false, muted: false, volume: 1, clips: [],
  });
  return p;
}

function findTrack(project, idOrNameOrIndex) {
  if (idOrNameOrIndex == null) return null;
  if (typeof idOrNameOrIndex === 'number') return project.tracks[idOrNameOrIndex] || null;
  const s = String(idOrNameOrIndex);
  return (
    project.tracks.find((t) => t.id === s) ||
    project.tracks.find((t) => t.name === s) ||
    project.tracks.find((t) => t.name.toLowerCase() === s.toLowerCase()) ||
    null
  );
}

function findClip(project, id) {
  for (const t of project.tracks) {
    const c = t.clips.find((x) => x.id === id);
    if (c) return { clip: c, track: t };
  }
  return null;
}

function allClips(project) {
  const out = [];
  for (const t of project.tracks) for (const c of t.clips) out.push({ clip: c, track: t });
  return out;
}

function duration(project) {
  let d = 0;
  for (const t of project.tracks) {
    if (t.kind === 'video' && t.hidden) continue;
    for (const c of t.clips) d = Math.max(d, c.start + c.duration);
  }
  return Math.max(0, round3(d));
}

function videoTracks(project) { return project.tracks.filter((t) => t.kind === 'video'); }
function audioTracks(project) { return project.tracks.filter((t) => t.kind === 'audio'); }

function round3(n) { return Math.round((Number(n) || 0) * 1000) / 1000; }

/** Normalise in/out from duration+speed so the model always stays consistent. */
function syncSourceRange(clip) {
  const dur = Math.max(0.001, round3(clip.duration));
  const sp = clip.speed > 0 ? clip.speed : 1;
  const need = dur * sp;
  if (clip.kind === 'image' || clip.kind === 'text' || clip.kind === 'sticker') {
    clip.out = dur; clip.in = 0; return clip;
  }
  if (clip.sourceDuration && clip.sourceDuration > 0) {
    clip.in = Math.max(0, Math.min(clip.in || 0, Math.max(0, clip.sourceDuration - 0.01)));
    clip.out = Math.min(clip.sourceDuration, round3(clip.in + need));
    if (clip.out - clip.in < 0.01) clip.out = Math.min(clip.sourceDuration, clip.in + 0.01);
  } else {
    clip.out = round3(clip.in + need);
  }
  return clip;
}

function sanitizeEffects(clip) {
  if (!Array.isArray(clip.effects)) clip.effects = [];
  clip.effects = clip.effects
    .filter((e) => e && typeof e.type === 'string')
    .map((e) => {
      const raw = String(e.type);
      const type = FX_CANON.get(raw) || FX_CANON.get(raw.replace(/_/g, '').toLowerCase()) || raw;
      const known = DEFAULT_FX_PARAM[type] || null;
      return { type, params: { ...(known || {}), ...(e.params || {}) } };
    });
  return clip;
}

/** Full-clamp of a project; called after every mutation. */
function normalize(project) {
  project.fps = Math.min(240, Math.max(1, Math.round(project.fps || 30)));
  project.width = Math.max(16, Math.round(project.width || 1920));
  project.height = Math.max(16, Math.round(project.height || 1080));
  project.master.volume = clamp(project.master?.volume ?? 1, 0, 4);
  project.tracks.forEach((t, i) => {
    t.index = i;
    t.id = t.id || uid(t.kind === 'audio' ? 'A' : 'V');
    t.kind = t.kind === 'audio' ? 'audio' : 'video';
    t.name = t.name || `${t.kind === 'audio' ? 'Audio' : 'Video'} ${i + 1}`;
    t.volume = clamp(t.volume ?? 1, 0, 4);
    t.hidden = !!t.hidden; t.locked = !!t.locked; t.muted = !!t.muted;
    t.clips = (t.clips || []).sort((a, b) => a.start - b.start).map((raw) => {
      const c = emptyClip(raw);
      c.trackId = t.id;
      c.duration = Math.max(0.02, round3(c.duration));
      c.start = Math.max(0, round3(c.start));
      c.speed = clamp(c.speed || 1, 0.05, 100);
      c.volume = clamp(c.volume ?? 1, 0, 4);
      c.opacity = clamp(c.opacity ?? 1, 0, 1);
      c.fade.in = clamp(c.fade.in, 0, c.duration);
      c.fade.out = clamp(c.fade.out, 0, c.duration);
      c.transform.scale = clamp(c.transform.scale || 1, 0.01, 20);
      c.transform.rotation = Number(c.transform.rotation) || 0;
      if (c.transitionOut) {
        c.transitionOut.duration = clamp(c.transitionOut.duration || 0.5, 0.04, c.duration);
        if (!TRANSITIONS.includes(c.transitionOut.type)) c.transitionOut.type = 'fade';
      }
      sanitizeEffects(c);
      syncSourceRange(c);
      return c;
    });
  });
  if (!project.tracks.some((t) => t.kind === 'video')) {
    project.tracks.unshift({ id: uid('V'), kind: 'video', name: 'Video 1', index: 0, hidden: false, locked: false, muted: false, volume: 1, clips: [] });
  }
  project.markers = (project.markers || []).map((m) => ({
    id: m.id || uid('mk'), time: Math.max(0, round3(m.time || 0)), label: String(m.label || ''), color: m.color || '#ffd166',
  }));
  project.revision = (project.revision || 0) + 1;
  project.duration = duration(project);
  project.updatedAt = Date.now();
  return project;
}

function clamp(v, a, b) { return Math.min(b, Math.max(a, Number(v) || 0)); }

/** Deepest free end (where a new clip can be appended) for a track. */
function trackEnd(track) {
  let e = 0;
  for (const c of track.clips) e = Math.max(e, c.start + c.duration);
  return e;
}

/**
 * Resolve the video track that carries the *topmost* visual content at time t
 * (used by the preview engine and by `frame.get`).
 */
function clipsAt(project, t, kindFilter) {
  const out = [];
  for (const tr of project.tracks) {
    if (tr.kind === 'video' && tr.hidden) continue;
    for (const c of tr.clips) {
      if (c.start <= t && t < c.start + c.duration + 1e-6) {
        if (kindFilter && !kindFilter.includes(c.kind)) continue;
        out.push({ clip: c, track: tr, local: t - c.start });
      }
    }
  }
  // bottom -> top order (tracks[0] is bottom)
  return out;
}

module.exports = {
  uid, newProject, emptyClip, findTrack, findClip, allClips, duration,
  videoTracks, audioTracks, normalize, syncSourceRange, clamp, round3,
  trackEnd, clipsAt, TRANSITIONS, DEFAULT_FX_PARAM, VIDEO_KINDS,
};
