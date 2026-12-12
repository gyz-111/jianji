'use strict';
/**
 * State store: holds the live project, applies operations, keeps an undo stack,
 * and emits change events that the GUI + RPC layers subscribe to.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const M = require('./project');
const { newProject, normalize, findTrack, findClip, uid, round3, clamp, duration, trackEnd } = M;

class Store extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(64);
    this.project = newProject({ name: 'Untitled Project' });
    this.assets = new Map();   // abs path -> probe info
    this.playhead = 0;
    this.playing = false;
    this.rate = 1;
    this.selection = { clips: [], tracks: [], markers: [] };
    this.history = [];
    this.future = [];
    this.libraries = { transitions: M.TRANSITIONS, effects: Object.keys(M.DEFAULT_FX_PARAM) };
  }

  /* ---------------- history ---------------- */
  snapshot(label = 'op') {
    this.history.push({ label, t: Date.now(), data: JSON.stringify(this.project) });
    if (this.history.length > 120) this.history.shift();
    this.future.length = 0;
  }
  undo() {
    const h = this.history.pop();
    if (!h) return { undone: false, reason: 'history empty' };
    this.future.push({ label: h.label, t: Date.now(), data: JSON.stringify(this.project) });
    this.project = JSON.parse(h.data);
    this.emitChange('undo', h.label);
    return { undone: true, label: h.label, revision: this.project.revision };
  }
  redo() {
    const f = this.future.pop();
    if (!f) return { undone: false, reason: 'nothing to redo' };
    this.history.push({ label: f.label, t: Date.now(), data: JSON.stringify(this.project) });
    this.project = JSON.parse(f.data);
    this.emitChange('redo', f.label);
    return { undone: true, label: f.label, revision: this.project.revision };
  }

  emitChange(kind, detail) {
    this.emit('change', { kind, detail, revision: this.project.revision, duration: duration(this.project) });
  }

  /* ---------------- persistence ---------------- */
  save(file) {
    const target = file || this.project.path || path.join(appDirs().projects, `${slug(this.project.name)}.ygcut.json`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    this.project.path = path.resolve(target);
    const payload = JSON.stringify({ app: 'YGCut', ...this.project, assets: this.assetList() }, null, 2);
    fs.writeFileSync(this.project.path, payload, 'utf8');
    return { path: this.project.path, bytes: Buffer.byteLength(payload) };
  }
  load(file) {
    const abs = path.resolve(file);
    if (!abs.endsWith('.ygcut.json') && !abs.endsWith('.json')) throw new Error('请提供 .ygcut.json 项目文件');
    const j = JSON.parse(fs.readFileSync(abs, 'utf8'));
    if (!j || !Array.isArray(j.tracks)) throw new Error('项目文件缺少 tracks，无法载入');
    delete j.app;
    const savedAssets = Array.isArray(j.assets) ? j.assets : [];
    delete j.assets;
    j.path = abs;
    this.project = normalize(j);
    this.assets = new Map();
    this.setAssets(savedAssets);
    this.history.length = 0; this.future.length = 0;
    this.playhead = 0;
    this.applyAudioFlags();
    this.emit('assets', { assets: this.assetList() });
    this.emitChange('load', abs);
    return { path: abs, tracks: this.project.tracks.length, duration: duration(this.project) };
  }

  /** Replace the whole asset library (project load / session restore). */
  setAssets(list) {
    this.assets = new Map();
    for (const a of Array.isArray(list) ? list : []) {
      if (!a || !a.path) continue;
      try { this.assets.set(path.resolve(a.path), a); } catch (e) { /* skip bad row */ }
    }
    return { count: this.assets.size };
  }
  clearAssets() {
    this.assets.clear();
    this.emit('assets', { assets: [] });
    return { assets: 0 };
  }
  /** Fill `sourceHasAudio` on clips from the asset registry (old projects). */
  applyAudioFlags() {
    for (const { clip } of M.allClips(this.project)) {
      if (!clip.source || clip.kind !== 'video' || clip.sourceHasAudio !== undefined) continue;
      const a = this.assets.get(path.resolve(clip.source));
      if (a) clip.sourceHasAudio = !!a.hasAudio;
    }
  }

  /* ---------------- assets ---------------- */
  async registerAsset(file, probeFn) {
    const abs = path.resolve(file);
    if (!fs.existsSync(abs)) throw new Error(`文件不存在: ${abs}`);
    const info = await probeFn(abs);
    info.id = uid('as');
    info.addedAt = Date.now();
    info.needsProxy = false;
    info.proxy = null;
    info.proxyStatus = 'none';
    this.assets.set(abs, info);
    // newly probed source: backfill the audio flag on clips added before the probe
    for (const { clip } of M.allClips(this.project)) {
      if (clip.source && path.resolve(clip.source) === abs && clip.sourceHasAudio === undefined) clip.sourceHasAudio = !!info.hasAudio;
    }
    this.emit('assets', { assets: this.assetList() });
    // kick off a proxy in the background for codecs/sizes Chromium cannot play live
    if (this.proxyHook && this.proxyHook.needsProxy(info)) {
      info.needsProxy = true;
      info.proxyStatus = 'queued';
      this.emit('assets', { assets: this.assetList() });
      this.proxyHook.ensure(info).then((r) => {
        info.proxyStatus = r && r.exists ? 'ready' : (r && r.status) || 'failed';
        info.proxy = r && r.exists ? r.path : null;
        info.proxyError = r && r.error ? r.error : null;
        this.emit('assets', { assets: this.assetList() });
        this.emitChange('asset.proxy', abs);
      }).catch(() => { info.proxyStatus = 'failed'; });
    }
    return info;
  }
  assetList() { return [...this.assets.values()]; }
  getAsset(p) { return this.assets.get(path.resolve(p)) || null; }

  /**
   * A clip previews through its proxy when one is ready; export always uses the
   * original. The on-disk cache is consulted even when the source is not in the
   * asset map, which is the normal case for a restored project or for a clip
   * created straight from a path — otherwise a perfectly good proxy from a
   * previous session stayed invisible and the layer died on a decoder error.
   */
  previewSourceFor(source) {
    if (!source) return null;
    const abs = path.resolve(source);
    const a = this.assets.get(abs);
    if (a) {
      if (a.proxy && a.proxyStatus === 'ready' && fs.existsSync(a.proxy)) return a.proxy;
      if (!a.needsProxy) return source;
    }
    const onDisk = this.proxyHook && this.proxyHook.resolve ? this.proxyHook.resolve(abs) : null;
    return onDisk || source;
  }

  /** true when this source cannot be decoded live and still has no proxy */
  needsProxyFor(source) {
    if (!source) return false;
    const abs = path.resolve(source);
    const a = this.assets.get(abs);
    if (a) return !!a.needsProxy && !(a.proxy && a.proxyStatus === 'ready');
    const onDisk = this.proxyHook && this.proxyHook.resolve ? this.proxyHook.resolve(abs) : null;
    return !onDisk;
  }
  /** proxy state for one clip, used by the UI badge */
  previewMetaFor(source) {
    if (!source) return null;
    const a = this.assets.get(path.resolve(source));
    if (!a) return null;
    return {
      needsProxy: !!a.needsProxy, proxyStatus: a.proxyStatus || 'none',
      proxyReady: !!(a.proxy && a.proxyStatus === 'ready'),
      proxy: a.proxy || null, proxyError: a.proxyError || null,
      codec: a.videoCodec || '', width: a.width, height: a.height,
    };
  }

  /* ---------------- tracks ---------------- */
  addTrack(kind = 'video', opts = {}) {
    this.snapshot('addTrack');
    const k = kind === 'audio' ? 'audio' : 'video';
    const t = {
      id: uid(k === 'audio' ? 'A' : 'V'), kind: k,
      name: opts.name || `${k === 'audio' ? 'Audio' : 'Video'} ${this.project.tracks.filter((x) => x.kind === k).length + 1}`,
      index: this.project.tracks.length, hidden: false, locked: false, muted: false, volume: 1, clips: [],
    };
    if (typeof opts.at === 'number') this.project.tracks.splice(clamp(opts.at, 0, this.project.tracks.length), 0, t);
    else this.project.tracks.push(t);
    normalize(this.project);
    this.emitChange('track.add', t.id);
    return t;
  }
  removeTrack(id) {
    this.snapshot('removeTrack');
    const before = this.project.tracks.length;
    this.project.tracks = this.project.tracks.filter((t) => t.id !== id && t.name !== id);
    normalize(this.project);
    this.emitChange('track.remove', id);
    return { removed: before - this.project.tracks.length, tracks: this.project.tracks.length };
  }
  updateTrack(id, patch = {}) {
    this.snapshot('updateTrack');
    const t = findTrack(this.project, id);
    if (!t) throw new Error(`找不到轨道 ${id}`);
    for (const key of ['name', 'hidden', 'locked', 'muted']) if (patch[key] !== undefined) t[key] = key === 'name' ? String(patch[key]) : !!patch[key];
    if (patch.volume !== undefined) t.volume = clamp(patch.volume, 0, 4);
    normalize(this.project);
    this.emitChange('track.update', t.id);
    return t;
  }
  moveTrack(id, to) {
    this.snapshot('moveTrack');
    const from = this.project.tracks.findIndex((t) => t.id === id || t.name === id);
    if (from < 0) throw new Error(`找不到轨道 ${id}`);
    const [t] = this.project.tracks.splice(from, 1);
    this.project.tracks.splice(clamp(Math.round(to), 0, this.project.tracks.length), 0, t);
    normalize(this.project);
    this.emitChange('track.move', t.id);
    return { from, to };
  }

  /* ---------------- clips ---------------- */
  addClip(opts = {}) {
    this.snapshot('addClip');
    let track = findTrack(this.project, opts.track);
    if (!track) {
      const wantAudio = opts.kind === 'audio';
      track = this.project.tracks.find((t) => (wantAudio ? t.kind === 'audio' : t.kind === 'video') && !t.locked);
      if (!track) track = this.addTrack(wantAudio ? 'audio' : 'video');
    }
    if (track.locked) throw new Error(`轨道 ${track.name} 已锁定`);

    const kind = opts.kind || 'video';
    let source = opts.source ? path.resolve(opts.source) : null;
    if (source && !this.assets.has(source) && kind !== 'text') {
      // lazy probe registration handled by caller; keep going
    }
    const info = source ? this.assets.get(source) : null;
    const assetDur = info && info.duration ? info.duration : 0;
    const isStatic = kind === 'image' || kind === 'text' || kind === 'sticker';

    let start = opts.start != null ? round3(opts.start) : null;
    if (start == null) start = opts.append === false ? 0 : round3(trackEnd(track));
    let dur = opts.duration != null ? round3(opts.duration) : null;
    if (dur == null) dur = isStatic ? 3 : (assetDur ? round3(assetDur) : 5);

    const clip = M.emptyClip({
      kind, name: opts.name || (source ? path.basename(source) : (kind === 'text' ? 'Text' : 'Clip')),
      source, start, duration: dur,
      in: opts.in != null ? round3(opts.in) : 0,
      out: opts.out != null ? round3(opts.out) : (isStatic ? dur : (assetDur ? round3((opts.in || 0) + dur * (opts.speed || 1)) : dur)),
      speed: opts.speed || 1, volume: opts.volume ?? 1, opacity: opts.opacity ?? 1,
      muted: !!opts.muted, reverse: !!opts.reverse,
      fade: { in: opts.fadeIn || 0, out: opts.fadeOut || 0 },
      transform: { x: 0, y: 0, scale: 1, rotation: 0, flip: false, ...(opts.transform || {}) },
      effects: opts.effects || [],
      transitionOut: opts.transition ? { type: opts.transition.type || 'fade', duration: round3(opts.transition.duration || 0.5) } : null,
      text: opts.text || (kind === 'text' ? { content: opts.content || 'Title', fontSize: opts.fontSize || 72, color: opts.color || '#ffffff', align: opts.align || 'center', x: this.project.width / 2, y: this.project.height / 2 } : null),
      sourceDuration: info ? info.duration : (opts.sourceDuration || 0),
      sourceWidth: info ? info.width : (opts.sourceWidth || 0),
      sourceHeight: info ? info.height : (opts.sourceHeight || 0),
      sourceFps: info ? info.fps : 0,
      sourceHasAudio: info ? !!info.hasAudio : (opts.sourceHasAudio !== undefined ? !!opts.sourceHasAudio : undefined),
      color: opts.color || null,
    });
    track.clips.push(clip);
    normalize(this.project);
    this.emitChange('clip.add', clip.id);
    return clip;
  }

  updateClip(id, patch = {}) {
    this.snapshot('updateClip');
    const found = findClip(this.project, id);
    if (!found) throw new Error(`找不到片段 ${id}`);
    const c = found.clip;
    const scalar = ['name', 'start', 'duration', 'in', 'out', 'speed', 'volume', 'opacity', 'muted', 'reverse', 'locked'];
    for (const k of scalar) if (patch[k] !== undefined) {
      if (k === 'muted' || k === 'reverse' || k === 'locked') c[k] = !!patch[k];
      else if (k === 'name') c[k] = String(patch[k]);
      else c[k] = Number(patch[k]);
    }
    if (patch.fade) c.fade = { ...c.fade, ...patch.fade };
    if (patch.transform) c.transform = { ...c.transform, ...patch.transform };
    if (patch.text) c.text = { ...(c.text || {}), ...patch.text };
    if (patch.effects !== undefined) c.effects = patch.effects;
    if (patch.transition !== undefined) c.transitionOut = patch.transition ? { type: patch.transition.type || 'fade', duration: round3(patch.transition.duration || 0.5) } : null;
    if (patch.source) { c.source = path.resolve(patch.source); }
    normalize(this.project);
    this.emitChange('clip.update', c.id);
    return c;
  }

  removeClip(id) {
    this.snapshot('removeClip');
    const found = findClip(this.project, id);
    if (!found) throw new Error(`找不到片段 ${id}`);
    found.track.clips = found.track.clips.filter((x) => x.id !== id);
    normalize(this.project);
    this.emitChange('clip.remove', id);
    return { removed: id, track: found.track.name };
  }

  /** Split one clip at an absolute project time. */
  splitClip(id, at) {
    this.snapshot('splitClip');
    const found = findClip(this.project, id);
    if (!found) throw new Error(`找不到片段 ${id}`);
    const c = found.clip;
    const t = round3(at != null ? at : this.playhead);
    if (t <= c.start + 0.02 || t >= c.start + c.duration - 0.02) throw new Error(`切点 ${t} 不在片段 ${id} [${c.start}, ${round3(c.start + c.duration)}] 内部`);
    const leftDur = round3(t - c.start);
    const isStatic = c.kind === 'image' || c.kind === 'text' || c.kind === 'sticker';
    const right = JSON.parse(JSON.stringify(c));
    right.id = uid('clip');
    right.start = t;
    right.duration = round3(c.duration - leftDur);
    if (!isStatic) {
      const advanced = round3(leftDur * (c.speed || 1));
      right.in = round3((c.in || 0) + advanced);
      right.out = round3((c.out || 0));
    } else { right.in = 0; }
    right.fade = { in: 0, out: c.fade.out };
    c.duration = leftDur;
    c.fade = { in: c.fade.in, out: 0 };
    c.transitionOut = null;
    found.track.clips.push(right);
    normalize(this.project);
    this.emitChange('clip.split', id);
    return { left: c.id, right: right.id, at: t };
  }

  /** Ripple-split every clip at the playhead (or given times). */
  splitAllAt(times) {
    const list = (times && times.length ? times : [this.playhead]).map((t) => round3(t));
    const produced = [];
    for (const t of list) {
      for (const { clip } of [...M.allClips(this.project)]) {
        if (clip.locked) continue;
        if (t > clip.start + 0.02 && t < clip.start + clip.duration - 0.02) {
          try { produced.push(this.splitClip(clip.id, t)); } catch (e) { /* skip */ }
        }
      }
    }
    return { splits: produced, count: produced.length };
  }

  moveClip(id, patch = {}) {
    this.snapshot('moveClip');
    const found = findClip(this.project, id);
    if (!found) throw new Error(`找不到片段 ${id}`);
    let toTrack = found.track;
    if (patch.track) {
      const nt = findTrack(this.project, patch.track);
      if (!nt) throw new Error(`找不到轨道 ${patch.track}`);
      if (nt.locked) throw new Error(`轨道 ${nt.name} 已锁定`);
      found.track.clips = found.track.clips.filter((x) => x.id !== id);
      nt.clips.push(found.clip);
      toTrack = nt;
    }
    if (patch.start !== undefined) found.clip.start = round3(Math.max(0, patch.start));
    if (patch.startDelta !== undefined) found.clip.start = round3(Math.max(0, found.clip.start + patch.startDelta));
    if (patch.to === 'end') found.clip.start = round3(trackEnd(toTrack) - (toTrack.clips.length > 1 ? found.clip.duration : 0));
    if (patch.to === 'playhead') found.clip.start = round3(Math.max(0, this.playhead));
    normalize(this.project);
    this.emitChange('clip.move', id);
    return { id, start: found.clip.start, track: toTrack.name };
  }

  trimClip(id, patch = {}) {
    this.snapshot('trimClip');
    const found = findClip(this.project, id);
    if (!found) throw new Error(`找不到片段 ${id}`);
    const c = found.clip;
    const isStatic = c.kind === 'image' || c.kind === 'text' || c.kind === 'sticker';
    let start = c.start; let dur = c.duration;
    if (patch.start !== undefined) { const ns = round3(Math.max(0, patch.start)); if (!isStatic) c.in = round3((c.in || 0) + (ns - start)); start = ns; }
    if (patch.duration !== undefined) dur = round3(Math.max(0.04, patch.duration));
    if (patch.end !== undefined) dur = round3(Math.max(0.04, patch.end - start));
    if (patch.in !== undefined && !isStatic) c.in = round3(Math.max(0, patch.in));
    if (patch.out !== undefined && !isStatic) c.out = round3(Math.max(0.04, patch.out));
    if (patch.inDelta !== undefined && !isStatic) c.in = round3(Math.max(0, (c.in || 0) + patch.inDelta));
    if (patch.duration) dur = patch.duration;
    c.start = start; c.duration = dur;
    if (!isStatic) c.out = round3((c.in || 0) + dur * (c.speed || 1));
    normalize(this.project);
    this.emitChange('clip.trim', id);
    return { id, start: c.start, duration: c.duration, in: c.in, out: c.out };
  }

  /** Delete a range and pull later clips left (ripple delete). */
  deleteRange(from, to, opts = {}) {
    this.snapshot('deleteRange');
    const a = round3(Math.min(from, to)); const b = round3(Math.max(from, to));
    const w = round3(b - a);
    let affected = 0;
    const tracks = opts.track ? [findTrack(this.project, opts.track)].filter(Boolean) : this.project.tracks;
    for (const t of tracks) {
      const keep = [];
      for (const c of t.clips) {
        if (c.start >= b || c.start + c.duration <= a) {
          if (c.start >= a) c.start = round3(c.start - w);
          keep.push(c); affected += 1;
        } else if (c.start >= a && c.start + c.duration <= b) {
          affected += 1; // fully removed
        } else {
          // overlaps: shrink
          const before = c.start < a;
          if (before) { c.duration = round3(a - c.start); if (c.out) c.out = round3((c.in || 0) + c.duration * (c.speed || 1)); keep.push(c); }
          else {
            const cut = round3(a - c.start);
            c.start = a; c.duration = round3(c.duration - cut);
            if (c.kind === 'video') { c.in = round3((c.in || 0) + cut * (c.speed || 1)); c.out = round3((c.in || 0) + c.duration * (c.speed || 1)); }
            keep.push(c);
          }
          affected += 1;
        }
      }
      t.clips = keep;
    }
    this.project.markers = this.project.markers.filter((m) => m.time < a || (m.time = round3(m.time - w)) >= 0);
    normalize(this.project);
    this.playhead = Math.min(this.playhead, duration(this.project));
    this.emitChange('range.delete', `${a}-${b}`);
    return { from: a, to: b, removedWindow: w, touchedClips: affected, duration: duration(this.project) };
  }

  /* ---------------- effects / audio ---------------- */
  applyEffect(clipIds, effect) {
    this.snapshot('applyEffect');
    const ids = Array.isArray(clipIds) ? clipIds : [clipIds];
    const done = [];
    for (const id of ids) {
      const found = findClip(this.project, id) || (id === 'selected' ? this.selection.clips.map((c) => findClip(this.project, c)).filter(Boolean).map((x) => x.clip) : null);
      const targets = Array.isArray(found) ? found : found ? [found.clip] : [];
      for (const c of targets) {
        c.effects = c.effects || [];
        if (effect.remove) c.effects = c.effects.filter((e) => e.type !== effect.type);
        else c.effects.push({ type: effect.type, params: effect.params || {} });
        done.push(c.id);
      }
    }
    normalize(this.project);
    this.emitChange('effect.apply', done.join(','));
    return { applied: done.length, clips: done };
  }
  clearEffects(clipIds) {
    this.snapshot('clearEffects');
    const ids = clipIds || this.selection.clips;
    let n = 0;
    for (const id of (Array.isArray(ids) ? ids : [ids])) {
      const f = findClip(this.project, id);
      if (f) { f.clip.effects = []; n += 1; }
    }
    normalize(this.project);
    this.emitChange('effect.clear', String(n));
    return { cleared: n };
  }

  /* ---------------- markers ---------------- */
  addMarker(time, label, color) {
    this.snapshot('addMarker');
    const m = { id: uid('mk'), time: round3(time != null ? time : this.playhead), label: String(label || ''), color: color || '#ffd166' };
    this.project.markers.push(m);
    normalize(this.project);
    this.emitChange('marker.add', m.id);
    return m;
  }
  removeMarker(id) {
    this.snapshot('removeMarker');
    this.project.markers = this.project.markers.filter((m) => m.id !== id);
    normalize(this.project);
    this.emitChange('marker.remove', id);
    return { removed: id };
  }

  /* ---------------- sequence settings ---------------- */
  setSettings(patch = {}) {
    this.snapshot('settings');
    for (const k of ['name', 'fps', 'width', 'height', 'background']) if (patch[k] !== undefined) this.project[k] = patch[k];
    if (patch.volume !== undefined) this.project.master.volume = clamp(patch.volume, 0, 4);
    if (patch.resolution) {
      const m = String(patch.resolution).match(/(\d+)\s*[x*]\s*(\d+)/);
      if (m) { this.project.width = Number(m[1]); this.project.height = Number(m[2]); }
    }
    normalize(this.project);
    this.emitChange('settings', Object.keys(patch).join(','));
    return { fps: this.project.fps, width: this.project.width, height: this.project.height, duration: duration(this.project) };
  }

  /* ---------------- transport / selection ---------------- */
  seek(t) {
    this.playhead = clamp(round3(t), 0, Math.max(0.1, duration(this.project)));
    this.emit('transport', { playhead: this.playhead, playing: this.playing, rate: this.rate });
    return { playhead: this.playhead };
  }
  setPlaying(p) { this.playing = !!p; this.emit('transport', { playhead: this.playhead, playing: this.playing, rate: this.rate }); return { playing: this.playing, rate: this.rate }; }
  setRate(r) { this.rate = clamp(Number(r) || 1, 0.1, 4); this.emit('transport', { playhead: this.playhead, playing: this.playing, rate: this.rate }); return { playing: this.playing, rate: this.rate }; }
  select(what) {
    this.selection = { clips: [], tracks: [], markers: [], ...this.selection, ...(what || {}) };
    if (what && what.clips === 'all') this.selection.clips = M.allClips(this.project).map((x) => x.clip.id);
    if (what && what.clips === 'none') this.selection.clips = [];
    this.emit('selection', this.selection);
    return this.selection;
  }

  /* ---------------- bulk helpers used by AI tools ---------------- */
  stateSummary() {
    const p = this.project;
    return {
      name: p.name, revision: p.revision, path: p.path,
      fps: p.fps, width: p.width, height: p.height, background: p.background,
      duration: duration(p), masterVolume: p.master.volume,
      playhead: this.playhead, playing: this.playing, rate: this.rate,
      tracks: p.tracks.map((t) => ({
        id: t.id, index: t.index, name: t.name, kind: t.kind,
        hidden: t.hidden, locked: t.locked, muted: t.muted, volume: t.volume,
        clipCount: t.clips.length, end: round3(trackEnd(t)),
        clips: t.clips.map((c) => ({
          id: c.id, name: c.name, kind: c.kind, start: c.start, duration: c.duration, end: round3(c.start + c.duration),
          in: c.in, out: c.out, speed: c.speed, volume: c.volume, opacity: c.opacity, muted: c.muted,
          effects: c.effects.map((e) => e.type), transitionOut: c.transitionOut,
          source: c.source, sourceName: c.source ? path.basename(c.source) : null,
          sourceDuration: c.sourceDuration || 0, sourceWidth: c.sourceWidth || 0, sourceHeight: c.sourceHeight || 0,
          sourceHasAudio: c.sourceHasAudio !== false, color: c.color || null,
          transform: c.transform, fade: c.fade, text: c.text, blend: c.blend || null, objectFit: c.objectFit || null,
          locked: !!c.locked, trackId: t.id,
          previewSource: c.kind === 'video' ? this.previewSourceFor(c.source) : (c.source || null),
          needsProxy: c.kind === 'video' ? this.needsProxyFor(c.source) : false,
        })),
      })),
      markers: p.markers,
      assets: this.assetList().map((a) => ({ path: a.path, name: a.name, kind: a.kind, duration: a.duration, width: a.width, height: a.height, hasAudio: a.hasAudio, videoCodec: a.videoCodec, bitrate: a.bitrate, needsProxy: !!a.needsProxy, proxyStatus: a.proxyStatus || 'none', proxy: a.proxy || null, proxyError: a.proxyError || null })),
      selection: this.selection,
      undoDepth: this.history.length,
    };
  }
}

function slug(s) { return String(s || 'project').replace(/[^\w.\-\u4e00-\u9fa5]+/g, '_').slice(0, 60) || 'project'; }
function appDirs() {
  const base = process.env.YGCUT_DATA || path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'YGCut');
  const projects = path.join(base, 'projects');
  fs.mkdirSync(projects, { recursive: true });
  return { base, projects };
}

module.exports = { Store, appDirs, slug };
