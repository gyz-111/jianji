'use strict';
/**
 * AI tool registry.
 * Each tool = { name, description, params (JSON schema-ish), handler }.
 * The registry is the single source of truth: it powers the TCP/HTTP RPC server,
 * the MCP-style manifest the harness can pull, and a compact "system prompt tool
 * card" the model can be fed directly.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  TRANSITIONS, DEFAULT_FX_PARAM, allClips, findClip, findTrack, duration, trackEnd, newProject, normalize,
} = require('./project');

function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }
function resolveClip(store, id) {
  if (!id) throw new Error('需要 clip id');
  if (id === 'all') return allClips(store.project).map((x) => x.clip);
  if (id === 'selected') {
    const list = store.selection.clips.map((x) => findClip(store.project, x)).filter(Boolean).map((x) => x.clip);
    if (!list.length) throw new Error('当前没有选中的片段');
    return list;
  }
  const f = findClip(store.project, id);
  if (!f) throw new Error(`找不到片段 ${id}`);
  return [f.clip];
}
function resolveClipsLoose(store, spec) {
  if (!spec || spec === 'all') return allClips(store.project).map((x) => x.clip);
  if (spec === 'selected') return resolveClip(store, 'selected');
  if (Array.isArray(spec)) { const out = []; for (const id of spec) out.push(...resolveClip(store, id)); return out; }
  return resolveClip(store, String(spec));
}

function buildRegistry({ store, ff, engine, proxy }) {
  const tools = {};
  const add = (name, def) => { tools[name] = def; };
  const prox = proxy || null;

  /* ---------- introspection ---------- */
  add('state.get', {
    description: '读取完整时间线状态（轨道、片段、素材、播放头、时长）。做任何修改前先调用它。',
    params: { verbose: 'bool? 是否包含每个片段全部字段' },
    async handler(a) { const s = store.stateSummary(); return a && a.verbose ? s : { ...s, tracks: s.tracks.map((t) => ({ ...t, clips: t.clips })) }; },
  });
  add('project.info', {
    description: '获取序列设置与统计：fps、分辨率、时长、轨道数、片段数、总素材数。',
    params: {},
    async handler() {
      const p = store.project;
      const clips = allClips(p);
      const kinds = {};
      for (const { clip } of clips) kinds[clip.kind] = (kinds[clip.kind] || 0) + 1;
      return {
        name: p.name, path: p.path, fps: p.fps, width: p.width, height: p.height,
        duration: duration(p), tracks: p.tracks.length, clips: clips.length, clipKinds: kinds,
        markers: p.markers.length, assets: store.assetList().length, revision: p.revision,
        ffmpeg: ff.locateBin(),
      };
    },
  });
  add('tool.list', {
    description: '列出所有可被 AI 调用的工具（名称+说明+参数）。',
    params: { match: 'string? 按名称过滤' },
    async handler(a) {
      const names = Object.keys(tools).filter((n) => !a.match || n.includes(a.match));
      return { count: names.length, tools: names.map((n) => ({ name: n, description: tools[n].description, params: tools[n].params })) };
    },
  });
  add('tool.manifest', {
    description: '返回可直接塞进 LLM system prompt 的工具卡片（JSON 字符串）。',
    params: {},
    async handler() {
      const manifest = Object.entries(tools).map(([name, d]) => ({ name, desc: d.description, params: d.params }));
      return { openrpc: 'YGCut/1.0', protocol: 'jsonrpc-2.0-lines', transport: engine.transports(), tools: manifest };
    },
  });
  add('timeline.summary', {
    description: '按时间顺序输出片段列表（含时间码），便于 AI 定位内容。',
    params: {},
    async handler() {
      const rows = allClips(store.project)
        .sort((x, y) => x.clip.start - y.clip.start)
        .map(({ clip, track }) => ({
          id: clip.id, track: track.name, kind: clip.kind, name: clip.name,
          start: clip.start, end: +(clip.start + clip.duration).toFixed(3),
          tcIn: timecode(clip.start, store.project.fps), tcOut: timecode(clip.start + clip.duration, store.project.fps),
          effects: clip.effects.map((e) => e.type),
        }));
      return { duration: duration(store.project), count: rows.length, clips: rows };
    },
  });

  /* ---------- media ---------- */
  add('media.import', {
    description: '导入一个或多个媒体文件（视频/音频/图片），返回探测到的元数据与 assetId。',
    params: { files: 'string[] 绝对路径', directory: 'string? 批量导入整个目录' },
    async handler(a) {
      let list = Array.isArray(a.files) ? a.files.slice() : a.file ? [a.file] : [];
      if (a.directory) {
        const dir = path.resolve(a.directory);
        const exts = [...ff.VIDEO_EXT, ...ff.AUDIO_EXT, ...ff.IMAGE_EXT];
        for (const f of fs.readdirSync(dir)) if (exts.includes(path.extname(f).toLowerCase())) list.push(path.join(dir, f));
      }
      if (!list.length) throw new Error('没有提供文件（files 或 directory）');
      const out = []; const errors = [];
      for (const f of list) {
        try {
          const info = await store.registerAsset(f, ff.probe);
          out.push(info);
        } catch (e) { errors.push({ file: f, error: String(e.message || e) }); }
      }
      store.emit('assets', { assets: store.assetList() });
      return { imported: out.length, assets: out, errors };
    },
  });
  add('media.list', {
    description: '列出素材库中所有已导入资源。',
    params: {},
    async handler() { return { count: store.assetList().length, assets: store.assetList() }; },
  });
  add('media.probe', {
    description: '探测单个媒体文件（时长/分辨率/fps/音轨）。不加入素材库。',
    params: { file: 'string 绝对路径' },
    async handler(a) { return await ff.probe(a.file); },
  });
  add('media.thumbnails', {
    description: '提取视频缩略图条（data URL JPEG），用于 AI 视觉理解画面。',
    params: { file: 'string? 或 clip id', count: 'int? 默认 16' },
    async handler(a) {
      let file = a.file;
      if (file && !fs.existsSync(path.resolve(file))) {
        const c = findClip(store.project, file);
        if (c) file = c.clip.source;
      }
      if (!file) throw new Error('需要 file 或 clip id');
      const r = await ff.thumbnails(file, num(a.count, 16));
      return { ...r, frames: r.frames, note: 'frames 是 base64 JPEG 列表' };
    },
  });
  add('media.waveform', {
    description: '生成音频波形图（data URL PNG）。',
    params: { file: 'string? 或 clip id', width: 'int?' },
    async handler(a) {
      let file = a.file;
      if (file && !fs.existsSync(path.resolve(file))) { const c = findClip(store.project, file); if (c) file = c.clip.source; }
      if (!file) throw new Error('需要 file');
      return await ff.waveform(file, { width: num(a.width, 900) });
    },
  });
  add('audio.loudness', {
    description: '测量音频响度（EBU R128: integrated LUFS / LRA / peak），用于自动降噪与对白对齐。',
    params: { file: 'string? 或 clip id' },
    async handler(a) {
      let file = a.file;
      if (file && !fs.existsSync(path.resolve(file))) { const c = findClip(store.project, file); if (c) file = c.clip.source; }
      if (!file) { const c = allClips(store.project).find((x) => x.clip.source && x.clip.kind === 'video'); file = c && c.clip.source; }
      if (!file) throw new Error('没有可测量的音频');
      return await ff.loudness(file);
    },
  });

  /* ---------- tracks ---------- */
  add('track.add', {
    description: '新建轨道。kind=video|audio。at=插入位置（可选）。',
    params: { kind: "'video'|'audio'", name: 'string?', at: 'int?' },
    async handler(a) { return store.addTrack(a.kind || 'video', { name: a.name, at: a.at }); },
  });
  add('track.remove', { description: '删除轨道（及其片段）。', params: { track: 'id 或 name' }, async handler(a) { return store.removeTrack(a.track); } });
  add('track.update', {
    description: '修改轨道属性：name / hidden / locked / muted / volume(0-4)。',
    params: { track: 'id 或 name', ...trackPatchParams() },
    async handler(a) { const { track, ...patch } = a; return store.updateTrack(track, patch); },
  });
  add('track.move', { description: '移动轨道顺序（0 = 最底层）。', params: { track: 'id', to: 'int' }, async handler(a) { return store.moveTrack(a.track, a.to); } });
  add('track.list', {
    description: '列出轨道概览。', params: {},
    async handler() {
      return store.project.tracks.map((t) => ({ id: t.id, index: t.index, name: t.name, kind: t.kind, clips: t.clips.length, hidden: t.hidden, locked: t.locked, volume: t.volume }));
    },
  });

  /* ---------- clips ---------- */
  add('clip.add', {
    description: '向轨道添加片段。kind=video|audio|image|text|sticker。start 省略则追加到轨道末尾；duration 省略则用素材全长（图片默认3s）。',
    params: {
      source: 'string 文件路径或 asset 路径', kind: "'video'|'audio'|'image'|'text'|'sticker'",
      track: 'id 或 name 或 index?', start: 'float? 秒', duration: 'float? 秒', in: 'float?', out: 'float?',
      speed: 'float? 0.05-100', volume: 'float? 0-4', opacity: 'float? 0-1', fadeIn: 'float?', fadeOut: 'float?',
      transition: "{type,duration} 到下一段的转场", effects: '[{type,params}]',
      name: 'string?', text: '{content,fontSize,color,align,x,y} 文本片段用', transform: '{x,y,scale,rotation,flip}',
    },
    async handler(a) {
      if (a.source) {
        const abs = path.resolve(a.source);
        if (!store.getAsset(abs) && fs.existsSync(abs)) { try { await store.registerAsset(abs, ff.probe); } catch (e) { /* ignore */ } }
        if (!a.kind) a.kind = ff.detectKind(abs);
      }
      if (a.kind === 'text' && !a.text && a.content) a.text = { content: a.content, fontSize: a.fontSize, color: a.color, align: a.align };
      const c = store.addClip(a);
      return { id: c.id, name: c.name, kind: c.kind, track: findTrack(store.project, c.trackId)?.name, start: c.start, duration: c.duration };
    },
  });
  add('clip.update', {
    description: '修改片段属性（start/duration/in/out/speed/volume/opacity/muted/reverse/fade/transform/text/effects）。',
    params: { clip: 'id 或 "selected"', ...clipPatchParams() },
    async handler(a) {
      const { clip, ...patch } = a;
      const targets = resolveClip(store, clip);
      return { updated: targets.map((c) => store.updateClip(c.id, patch).id) };
    },
  });
  add('clip.remove', { description: '删除片段。clip 可为 id、id 数组或 "selected"/"all"。', params: { clip: 'id|id[]|"selected"|"all"' }, async handler(a) {
    const list = a.clip === 'all' ? allClips(store.project).map((x) => x.clip.id) : (Array.isArray(a.clip) ? a.clip : [a.clip]);
    const out = []; for (const id of list) { try { out.push(store.removeClip(id)); } catch (e) { /* ignore */ } }
    return { removed: out.length, detail: out };
  } });
  add('clip.split', {
    description: '在指定时间切分片段。time 省略用播放头。mode=all 则切所有跨点的片段。',
    params: { clip: 'id（mode=all 时可省略）', time: 'float? 秒', mode: "'one'|'all'" },
    async handler(a) {
      if (a.mode === 'all' || !a.clip || a.clip === 'all') return store.splitAllAt(a.time != null ? [num(a.time)] : null);
      return store.splitClip(a.clip, a.time);
    },
  });
  add('clip.move', { description: '移动片段到新位置或新轨道：start / startDelta / track / to="end"|"playhead"。', params: { clip: 'id', start: 'float?', startDelta: 'float?', track: 'id?', to: 'string?' }, async handler(a) {
    const { clip, ...patch } = a; return store.moveClip(clip, patch);
  } });
  add('clip.trim', { description: '修剪片段：set start/end/duration 或 in/inDelta。', params: { clip: 'id', start: 'float?', end: 'float?', duration: 'float?', in: 'float?', inDelta: 'float?' }, async handler(a) {
    const { clip, ...patch } = a; return store.trimClip(clip, patch);
  } });
  add('clip.find', {
    description: '按条件查找片段：name 模糊、kind、time（命中该时刻）、hasEffect。',
    params: { name: 'string?', kind: 'string?', time: 'float?', hasEffect: 'string?' },
    async handler(a) {
      let rows = allClips(store.project);
      if (a.name) rows = rows.filter((x) => String(x.clip.name).toLowerCase().includes(String(a.name).toLowerCase()));
      if (a.kind) rows = rows.filter((x) => x.clip.kind === a.kind);
      if (a.hasEffect) rows = rows.filter((x) => x.clip.effects.some((e) => e.type.includes(a.hasEffect)));
      if (a.time != null) rows = rows.filter((x) => x.clip.start <= a.time && x.time === undefined ? true : x.clip.start <= a.time && a.time < x.clip.start + x.clip.duration);
      return {
        count: rows.length,
        clips: rows.map(({ clip, track }) => ({ id: clip.id, name: clip.name, kind: clip.kind, track: track.name, start: clip.start, duration: clip.duration, source: clip.source, effects: clip.effects.map((e) => e.type) })),
      };
    },
  });
  add('clip.at', { description: '返回覆盖某时刻（或某秒区间）的片段。', params: { time: 'float', tolerance: 'float?' }, async handler(a) {
    const t = num(a.time, 0); const tol = num(a.tolerance, 0);
    const rows = allClips(store.project).filter((x) => x.clip.start - tol <= t && t <= x.clip.start + x.clip.duration + tol);
    return { time: t, hits: rows.map(({ clip, track }) => ({ id: clip.id, name: clip.name, kind: clip.kind, track: track.name, start: clip.start, duration: clip.duration })) };
  } });

  /* ---------- effects / transitions ---------- */
  add('effect.apply', {
    description: `给片段加特效。type ∈ ${Object.keys(DEFAULT_FX_PARAM).join(', ')}。clip 可传 id / id[] / "selected" / "all".`,
    params: { clip: 'id|id[]|"selected"|"all"', type: 'string', params: 'object?', remove: 'bool? 移除该特效' },
    async handler(a) {
      const ids = a.clip === 'all' ? allClips(store.project).map((x) => x.clip.id) : (Array.isArray(a.clip) ? a.clip : [a.clip]);
      return store.applyEffect(ids, { type: a.type, params: a.params || {}, remove: !!a.remove });
    },
  });
  add('effect.list', { description: '列出可用特效与转场类型。', params: {}, async handler() {
    return { effects: Object.entries(DEFAULT_FX_PARAM).map(([k, v]) => ({ type: k, defaults: v })), transitions: TRANSITIONS };
  } });
  add('effect.clear', { description: '清除片段特效（不传 clip 则清选中）。', params: { clip: 'id|id[]|"all"' }, async handler(a) {
    const ids = a.clip === 'all' ? allClips(store.project).map((x) => x.clip.id) : a.clip;
    return store.clearEffects(ids);
  } });
  add('transition.add', {
    description: `给片段设置到下一段的转场。type ∈ ${TRANSITIONS.join(', ')}。`,
    params: { clip: 'id', type: 'string', duration: 'float? 默认0.5' },
    async handler(a) {
      const list = resolveClip(store, a.clip);
      const out = [];
      for (const c of list) { store.updateClip(c.id, { transition: { type: TRANSITIONS.includes(a.type) ? a.type : 'fade', duration: num(a.duration, 0.5) } }); out.push(c.id); }
      return { applied: out.length };
    },
  });
  add('transition.remove', { description: '移除片段转场。', params: { clip: 'id' }, async handler(a) {
    const list = resolveClip(store, a.clip); for (const c of list) store.updateClip(c.id, { transition: null }); return { removed: list.map((c) => c.id) };
  } });

  /* ---------- audio ---------- */
  add('audio.volume', { description: '统一设置音量。scope=clip|track|master。value 0-4 (1=100%)。', params: { scope: 'string', id: 'string? clip/track id', value: 'float', fade: 'float? 淡入淡出秒' }, async handler(a) {
    const v = num(a.value, 1); const scope = a.scope || 'clip'; const out = [];
    if (scope === 'master') { store.setSettings({ volume: v }); out.push('master'); }
    else if (scope === 'track') { for (const t of (a.id ? [findTrack(store.project, a.id)] : store.project.tracks)) if (t) { store.updateTrack(t.id, { volume: v }); out.push(t.id); } }
    else { for (const c of resolveClipsLoose(store, a.id)) { const p = { volume: v }; if (a.fade) p.fade = { in: a.fade, out: a.fade }; store.updateClip(c.id, p); out.push(c.id); } }
    return { applied: out.length, ids: out };
  } });
  add('audio.mute', { description: '静音/取消静音（clip|track）。', params: { scope: 'string', id: 'string', muted: 'bool' }, async handler(a) {
    const m = a.muted !== false;
    if (a.scope === 'track') { const t = findTrack(store.project, a.id); if (!t) throw new Error('轨道不存在'); store.updateTrack(t.id, { muted: m }); return { track: t.id, muted: m }; }
    const list = resolveClipsLoose(store, a.id); for (const c of list) store.updateClip(c.id, { muted: m }); return { clips: list.map((c) => c.id), muted: m };
  } });
  add('audio.fade', { description: '设置淡入淡出（秒）。', params: { clip: 'id|id[]|"all"', fadeIn: 'float?', fadeOut: 'float?' }, async handler(a) {
    const list = resolveClipsLoose(store, a.clip); const out = [];
    for (const c of list) { store.updateClip(c.id, { fade: { in: num(a.fadeIn, c.fade.in), out: num(a.fadeOut, c.fade.out) } }); out.push(c.id); }
    return { applied: out.length };
  } });
  add('audio.normalize', {
    description: '按目标响度自动调整各音频片段音量（基于 ebur128 实测响度，对白归一化）。target 默认 -16 LUFS。',
    params: { target: 'float? LUFS', maxGain: 'float? 默认3' },
    async handler(a) {
      const target = num(a.target, -16); const maxGain = num(a.maxGain, 3);
      const changed = [];
      for (const { clip } of allClips(store.project)) {
        if (!clip.source || clip.kind === 'text' || clip.kind === 'image') continue;
        try {
          const m = await ff.loudness(clip.source);
          if (m.integrated == null) continue;
          const gainDb = target - m.integrated;
          const lin = Math.min(maxGain, Math.max(1 / maxGain, Math.pow(10, gainDb / 20)));
          store.updateClip(clip.id, { volume: +lin.toFixed(3) });
          changed.push({ id: clip.id, integrated: m.integrated, gainDb: +gainDb.toFixed(2), volume: +lin.toFixed(3) });
        } catch (e) { /* skip */ }
      }
      return { normalized: changed.length, detail: changed };
    },
  });

  /* ---------- text ---------- */
  add('text.add', {
    description: '添加文字/字幕片段。可给 start/duration 或 time range。默认叠加到新/现有视频轨。',
    params: { content: 'string', start: 'float', duration: 'float?', fontSize: 'int?', color: 'string?', font: 'string? 字体文件路径', align: "'left'|'center'|'right'", x: 'int?', y: 'int?', track: 'id?', bg: '{color,opacity,pad}', stroke: '{width,color}' },
    async handler(a) {
      const c = store.addClip({
        kind: 'text', start: a.start, duration: num(a.duration, 3), track: a.track,
        text: {
          content: String(a.content ?? ''), fontSize: num(a.fontSize, 72), color: a.color || '#ffffff',
          font: a.font || null,
          align: a.align || 'center', x: num(a.x, store.project.width / 2), y: num(a.y, store.project.height * 0.85),
          bg: a.bg || null, stroke: a.stroke || null,
        },
        name: (String(a.content || 'Text')).slice(0, 24),
      });
      return { id: c.id, start: c.start, duration: c.duration };
    },
  });
  add('text.subtitles', {
    description: '批量添加字幕。cues=[{start,end|duration,text,...style}]。',
    params: { cues: 'array', style: 'object? 全局默认样式', track: 'id?' },
    async handler(a) {
      const cues = Array.isArray(a.cues) ? a.cues : [];
      if (!cues.length) throw new Error('cues 为空');
      const base = { fontSize: 64, color: '#ffffff', align: 'center', x: store.project.width / 2, y: store.project.height * 0.86, stroke: { width: 3, color: '#000000' }, ...(a.style || {}) };
      const ids = [];
      for (const cue of cues) {
        const dur = cue.end != null ? Math.max(0.2, cue.end - cue.start) : num(cue.duration, 2.5);
        const c = store.addClip({
          kind: 'text', start: cue.start, duration: dur, name: String(cue.text || 'cue').slice(0, 20), track: a.track,
          text: { ...base, ...cue, content: String(cue.text ?? cue.content ?? '') },
        });
        ids.push(c.id);
      }
      return { added: ids.length, ids };
    },
  });
  add('text.fromSrt', {
    description: '解析 SRT/VTT 文件并生成字幕片段。file = .srt/.vtt 路径。',
    params: { file: 'string', style: 'object?', track: 'id?' },
    async handler(a) {
      const txt = fs.readFileSync(path.resolve(a.file), 'utf8');
      const cues = parseSrt(txt);
      const base = { fontSize: 64, color: '#ffffff', align: 'center', x: store.project.width / 2, y: store.project.height * 0.86, stroke: { width: 3, color: '#000000' }, ...(a.style || {}) };
      const ids = [];
      for (const cue of cues) {
        const c = store.addClip({ kind: 'text', start: cue.start, duration: Math.max(0.2, cue.end - cue.start), track: a.track, text: { ...base, content: cue.text }, name: cue.text.slice(0, 18) });
        ids.push(c.id);
      }
      return { parsed: cues.length, added: ids.length, ids: ids.slice(0, 40) };
    },
  });

  /* ---------- editing operations ---------- */
  add('edit.cutRange', { description: '删除 [from,to] 区间并左侧收拢（ripple delete）。', params: { from: 'float', to: 'float', track: 'id?' }, async handler(a) {
    return store.deleteRange(num(a.from), num(a.to), { track: a.track });
  } });
  add('edit.removeSilence', {
    description: '删除音频中的静音段（按响度阈值分段，ripple）。threshold dB 默认 -40，minSilence 秒默认 0.5。',
    params: { clip: 'id?（默认全部视频/音频片段）', threshold: 'float?', minSilence: 'float?', keepPadding: 'float?' },
    async handler(a) {
      const thr = num(a.threshold, -40); const minS = num(a.minSilence, 0.5); const pad = num(a.keepPadding, 0.12);
      const targets = resolveClipsLoose(store, a.clip || 'all').filter((c) => c.source && (c.kind === 'video' || c.kind === 'audio'));
      const ranges = [];
      for (const clip of targets) {
        const sil = await detectSilence(clip.source, thr, minS, ff);
        for (const s of sil) {
          const g0 = clip.start + Math.max(0, s.start - clip.in - pad);
          const g1 = clip.start + Math.min(clip.duration, s.end - clip.in + pad);
          if (g1 - g0 > 0.02) ranges.push({ from: g0, to: g1 });
        }
      }
      const merged = mergeRanges(ranges);
      const applied = [];
      for (const r of merged.sort((x, y) => y.from - x.from)) { applied.push(store.deleteRange(r.from, r.to)); }
      return { silentRanges: merged.length, removed: applied.length, durationAfter: duration(store.project) };
    },
  });
  add('edit.autoCutBeats', {
    description: '按固定节奏切片（节拍粗切）：每 interval 秒切一刀，可选随机抖动。',
    params: { interval: 'float 秒', jitter: 'float?', track: 'id?' },
    async handler(a) {
      const iv = Math.max(0.2, num(a.interval, 2)); const jt = num(a.jitter, 0);
      const times = [];
      for (let t = iv; t < duration(store.project); t += iv) times.push(+(t + (jt ? (Math.random() * 2 - 1) * jt : 0)).toFixed(3));
      return store.splitAllAt(times);
    },
  });
  add('edit.shuffleClips', { description: '打乱指定轨道片段顺序（保留时长，重排起点）。', params: { track: 'id' }, async handler(a) {
    const t = findTrack(store.project, a.track); if (!t) throw new Error('轨道不存在');
    store.snapshot('shuffle');
    const arr = t.clips.slice();
    for (let i = arr.length - 1; i > 0; i -= 1) { const j = Math.floor(Math.random() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; }
    let cur = 0; for (const c of arr) { c.start = +cur.toFixed(3); cur += c.duration; }
    t.clips = arr; normalizeOut();
    return { order: arr.map((c) => c.id) };
  } });
  add('edit.speedRamp', { description: '批量改变片段速度（clip|all）。keepPitch=true 时保留音调（asetempo）。', params: { clip: 'id|id[]|"all"', speed: 'float', keepPitch: 'bool?' }, async handler(a) {
    const list = resolveClipsLoose(store, a.clip); const sp = clampNum(num(a.speed, 1), 0.05, 100); const out = [];
    for (const c of list) {
      const newSrcSpan = c.duration * sp;
      store.updateClip(c.id, { speed: sp, out: +(((c.in || 0) + newSrcSpan)).toFixed(3), keepPitch: !!a.keepPitch });
      out.push(c.id);
    }
    return { applied: out.length, speed: sp };
  } });
  add('edit.durationFit', {
    description: '把所有片段速度调整到恰好铺满目标总时长（fit 音乐/卡点）。target 秒。',
    params: { target: 'float', track: 'id?', mode: "'speed'|'trim'" },
    async handler(a) {
      const target = num(a.target); if (!target) throw new Error('需要 target 秒');
      const t = a.track ? findTrack(store.project, a.track) : store.project.tracks.find((x) => x.kind === 'video');
      if (!t) throw new Error('轨道不存在');
      const cur = trackEnd(t); if (!cur) throw new Error('轨道为空');
      const k = cur / target;
      if (a.mode === 'trim') { let acc = 0; for (const c of t.clips) { const nd = Math.max(0.1, c.duration * k); store.updateClip(c.id, { duration: +nd.toFixed(3), start: +acc.toFixed(3) }); acc += nd; } }
      else { for (const c of t.clips) store.updateClip(c.id, { speed: clampNum((c.speed || 1) * k, 0.05, 100) }); }
      normalizeOut();
      return { from: +cur.toFixed(3), to: duration(store.project), factor: +k.toFixed(4) };
    },
  });
  add('edit.stabilize', { description: '给片段加防抖（deshake，导出与预览生效）。', params: { clip: 'id|id[]|"all"', strength: 'float? 1-10' }, async handler(a) {
    const list = resolveClipsLoose(store, a.clip); return store.applyEffect(list.map((c) => c.id), { type: 'stabilize', params: { strength: num(a.strength, 6) } });
  } });
  add('edit.noiseReduce', { description: '音频降噪（afftdn）。', params: { clip: 'id|id[]|"all"', amount: 'float? dB' }, async handler(a) {
    const list = resolveClipsLoose(store, a.clip); return store.applyEffect(list.map((c) => c.id), { type: 'noiseReduce', params: { nr: num(a.amount, 12) } });
  } });

  /* ---------- markers ---------- */
  add('marker.add', { description: '添加标记点。time 省略用播放头。', params: { time: 'float?', label: 'string?', color: 'string?' }, async handler(a) {
    const m = store.addMarker(a.time, a.label, a.color); return m;
  } });
  add('marker.remove', { description: '删除标记。', params: { id: 'string' }, async handler(a) { return store.removeMarker(a.id); } });
  add('marker.list', { description: '列出标记。', params: {}, async handler() { return store.project.markers; } });

  /* ---------- transport & view ---------- */
  add('transport.seek', { description: '移动播放头到 t 秒（或 tc "00:00:12.500"）。', params: { t: 'float|string', tc: 'string?' }, async handler(a) {
    const t = a.tc ? parseTc(a.tc) : num(a.t, 0); return store.seek(t);
  } });
  add('transport.play', { description: '播放/暂停/停止；rate 为播放速度倍率（0.1-4）。', params: { state: "'play'|'pause'|'stop'|'toggle'", rate: 'float?' }, async handler(a) {
    if (a.rate != null) store.setRate(a.rate);
    const st = a.state || 'toggle';
    if (st === 'stop') { store.setPlaying(false); store.seek(0); return { playing: false, playhead: 0, rate: store.rate }; }
    if (st === 'pause') return store.setPlaying(false);
    if (st === 'play') return store.setPlaying(true);
    return store.setPlaying(!store.playing);
  } });
  add('view.set', { description: '调整 GUI 视图：zoom、选中片段、滚动。', params: { zoom: 'float?', select: 'string[]?', scrollTo: 'float?' }, async handler(a) {
    if (a.select) store.select({ clips: a.select });
    store.emit('view', a);
    return { ok: true };
  } });
  add('selection.set', { description: '设置选中项。clips=id[]|"all"|"none"。', params: { clips: 'string|string[]', tracks: 'string[]?' }, async handler(a) { return store.select(a); } });

  /* ---------- history ---------- */
  add('history.undo', { description: '撤销一步。', params: {}, async handler() { return store.undo(); } });
  add('history.redo', { description: '重做一步。', params: {}, async handler() { return store.redo(); } });
  add('history.list', { description: '查看撤销栈深度。', params: {}, async handler() { return { undo: store.history.length, redo: store.future.length, top: store.history.slice(-8).map((h) => h.label) }; } });

  /* ---------- settings ---------- */
  add('settings.set', {
    description: '设置序列参数：name/fps/width/height/background/volume，或 resolution="1920x1080"。',
    params: { name: 'string?', fps: 'int?', width: 'int?', height: 'int?', resolution: 'string?', background: 'string?', volume: 'float?' },
    async handler(a) { return store.setSettings(a); },
  });
  add('settings.presets', { description: '返回常用分辨率/帧率预设。', params: {}, async handler() {
    return {
      resolutions: { '1080p': [1920, 1080], '720p': [1280, 720], '4K': [3840, 2160], 'vertical-1080': [1080, 1920], 'square': [1080, 1080], 'portrait-720': [720, 1280], 'cinema-2k': [2048, 1080] },
      fps: [23.976, 24, 25, 30, 50, 60],
      aspectPresets: { '16:9': [1920, 1080], '9:16': [1080, 1920], '1:1': [1080, 1080], '4:3': [1440, 1080], '2.39:1': [1920, 804] },
    };
  } });
  add('project.new', { description: '新建空项目（会丢弃当前项目与素材库；可先 project.save）。', params: { name: 'string?', fps: 'int?', resolution: 'string?' }, async handler(a) {
    store.project = newProject({ name: a.name, fps: a.fps });
    store.clearAssets();
    if (a.resolution) store.setSettings({ resolution: a.resolution });
    normalizeOut(); store.emitChange('new', a.name || 'Untitled Project');
    return { name: store.project.name, fps: store.project.fps, width: store.project.width, height: store.project.height };
  } });
  add('project.save', { description: '保存为 .ygcut.json（file 省略用当前路径/默认目录）。', params: { file: 'string?' }, async handler(a) { return store.save(a.file); } });
  add('project.load', { description: '载入 .ygcut.json 项目。', params: { file: 'string' }, async handler(a) { return store.load(a.file); } });
  add('project.exportJson', { description: '导出完整项目 JSON（内联返回，便于 AI 分析）。', params: {}, async handler() { return store.project; } });

  /* ---------- export ---------- */
  add('export.start', {
    description: `开始渲染导出。profile ∈ ${Object.keys(ff.PROFILES).join(', ')}。异步，返回 jobId。`,
    params: { output: 'string? 绝对路径', profile: 'string?', width: 'int?', height: 'int?', fps: 'int?' },
    async handler(a) {
      const jobId = `exp_${Date.now().toString(36)}`;
      const p = { ...a, jobId };
      ff.exportVideo(store.project, p).then((r) => store.emit('export', r)).catch((e) => store.emit('export', { id: jobId, status: 'failed', error: String(e.message || e) }));
      return { jobId, started: true, output: a.output || null, profile: a.profile || 'h264-source' };
    },
  });
  add('export.status', { description: '查询导出进度。', params: { job: 'jobId' }, async handler(a) { return ff.exportStatus(a.job); } });
  add('export.wait', { description: '阻塞等待导出结束（AI 收尾用），最多 timeoutMs。', params: { job: 'jobId', timeoutMs: 'int?' }, async handler(a) {
    const tmo = num(a.timeoutMs, 600000); const t0 = Date.now();
    for (;;) {
      const s = ff.exportStatus(a.job);
      if (s.status === 'done' || s.status === 'failed' || s.status === 'cancelled') return s;
      if (Date.now() - t0 > tmo) return { ...s, timedOut: true };
      await sleep(500);
    }
  } });
  add('export.list', { description: '列出导出任务。', params: {}, async handler() { return ff.exportList(); } });
  add('export.cancel', { description: '取消导出。', params: { job: 'jobId' }, async handler(a) { return ff.exportCancel(a.job); } });
  add('export.frame', { description: '渲染指定时刻的一帧 PNG（data URL），供 AI 看图核对画面。', params: { t: 'float', width: 'int?' }, async handler(a) {
    return await ff.previewFrame(store.project, num(a.t, store.playhead), { scale: a.width ? a.width / store.project.width : 0.5 });
  } });
  add('export.previewNow', { description: '渲染当前播放头一帧（等价 export.frame 但用播放头）。', params: {}, async handler() {
    return await ff.previewFrame(store.project, store.playhead, { scale: 0.5 });
  } });
  add('export.gif', { description: '导出时间段 GIF（预览用）。from/to 为项目时间秒。', params: { from: 'float', to: 'float', output: 'string?', fps: 'int?' }, async handler(a) {
    const from = Math.max(0, num(a.from, 0));
    const to = a.to != null ? num(a.to, from + 3) : from + 3;
    if (to <= from) throw new Error('需要 to > from');
    const p = JSON.parse(JSON.stringify(store.project));
    const out = path.resolve(a.output || path.join(os.tmpdir(), `ygcut-gif-${Date.now()}.gif`));
    const r = await ff.exportVideo(p, { output: out, profile: 'gif-preview', fps: num(a.fps, 12), from, to });
    return { ...r, range: [from, to] };
  } });

  /* ---------- batch / convenience ---------- */
  add('batch.run', {
    description: '顺序执行多条工具调用：[{name,args},...]。遇到错误默认停止（stopOnError=false 继续）。',
    params: { calls: 'array[{name,args}]', stopOnError: 'bool?' },
    async handler(a) {
      const list = Array.isArray(a.calls) ? a.calls : [];
      const results = []; let failed = 0;
      for (const call of list) {
        const rec = await invokeRaw(call.name, call.args || {});
        results.push({ name: call.name, ok: rec.ok, result: rec.ok ? rec.result : null, error: rec.ok ? null : rec.error });
        if (!rec.ok) { failed += 1; if (a.stopOnError !== false) { results.push({ stopped: true }); break; } }
      }
      return { executed: results.length, failed, results };
    },
  });
  add('preset.verticalShorts', {
    description: '一键把当前序列改成竖屏短视频规格（1080x1920），为每个视频片段自动生成居中模糊背景填充。',
    params: { source: 'id? 主素材片段（省略=全部视频片段）' },
    async handler(a) {
      const W = 1080; const H = 1920;
      store.setSettings({ width: W, height: H });
      const targets = a.source
        ? resolveClipsLoose(store, a.source).filter((c) => c.kind === 'video' && c.source)
        : allClips(store.project).map((x) => x.clip).filter((c) => c.kind === 'video' && c.source);
      if (!targets.length) return { width: W, height: H, blurFill: true, backgroundClips: 0 };
      let bgTrack = store.project.tracks.find((t) => t.kind === 'video' && t.name === '模糊背景');
      if (!bgTrack) bgTrack = store.addTrack('video', { at: 0, name: '模糊背景' });
      let made = 0;
      for (const c of targets) {
        const sw = c.sourceWidth || W; const sh = c.sourceHeight || H;
        const fit = Math.min(W / sw, H / sh) || 1;
        const cover = Math.max(W / sw, H / sh) || 1;
        store.updateClip(c.id, { transform: { ...(c.transform || {}), scale: 0.62 } });
        const dup = bgTrack.clips.some((b) => b.source === c.source && Math.abs(b.start - c.start) < 0.001);
        if (dup) continue;
        const bg = store.addClip({
          kind: 'video', source: c.source, start: c.start, duration: c.duration, in: c.in, speed: c.speed,
          track: bgTrack.id, muted: true, volume: 0, name: `BG ${c.name || ''}`.trim(),
          sourceWidth: sw, sourceHeight: sh, sourceDuration: c.sourceDuration,
        });
        store.updateClip(bg.id, { effects: [{ type: 'blur', params: { radius: 28 } }], transform: { scale: +(cover / fit).toFixed(3) } });
        made += 1;
      }
      normalizeOut();
      return { width: W, height: H, blurFill: true, backgroundClips: made };
    },
  });
  add('preset.intro', { description: '生成带淡入+文字标题的片头（自动插到 0 秒）。', params: { title: 'string', subtitle: 'string?', duration: 'float?', background: 'string?' }, async handler(a) {
    const d = num(a.duration, 3);
    const t = store.project.tracks.find((x) => x.kind === 'video' && !x.locked) || store.addTrack('video', { name: 'Titles' });
    // solid colour card: image clip without source renders as a generated colour frame
    const bg = store.addClip({ kind: 'image', name: 'IntroBG', start: 0, duration: d, track: t.id, source: null, color: a.background || '#0b0d12' });
    store.updateClip(bg.id, { start: 0 });
    const title = store.addClip({ kind: 'text', start: 0, duration: d, track: t.id, name: 'Title', text: { content: a.title || 'TITLE', fontSize: 120, color: '#ffffff', align: 'center', x: store.project.width / 2, y: store.project.height / 2 } });
    if (a.subtitle) store.addClip({ kind: 'text', start: 0.4, duration: Math.max(0.5, d - 0.4), track: t.id, name: 'Sub', text: { content: a.subtitle, fontSize: 48, color: '#cbd5e1', align: 'center', x: store.project.width / 2, y: store.project.height / 2 + 110 } });
    store.updateClip(title.id, { fade: { in: 0.5, out: 0.5 } });
    normalizeOut();
    return { title: title.id, background: bg.id, duration: d };
  } });
  add('preset.outro', { description: '生成片尾（淡出 + 结束字卡）。', params: { text: 'string?', duration: 'float?' }, async handler(a) {
    const d = num(a.duration, 3); const cur = duration(store.project);
    const t = store.project.tracks.find((x) => x.kind === 'video' && !x.locked) || store.addTrack('video');
    const last = store.project.tracks.flatMap((x) => x.clips).filter((c) => c.kind === 'video' && !x.locked).sort((p, q) => q.start - p.start)[0];
    if (last) store.updateClip(last.id, { fade: { ...last.fade, out: Math.min(1.5, last.duration) } });
    const card = store.addClip({ kind: 'text', start: cur, duration: d, track: t.id, name: 'Outro', text: { content: a.text || 'THE END', fontSize: 110, color: '#ffffff', align: 'center', x: store.project.width / 2, y: store.project.height / 2 } });
    store.updateClip(card.id, { fade: { in: 0, out: 0.8 } });
    normalizeOut();
    return { id: card.id, endAt: +duration(store.project).toFixed(3) };
  } });
  add('util.timecode', { description: '秒 ↔ 时间码互转。传 t 或传 tc。', params: { t: 'float?', tc: 'string?' }, async handler(a) {
    if (a.tc) return { tc: a.tc, seconds: parseTc(a.tc), frames: Math.round(parseTc(a.tc) * store.project.fps) };
    return { seconds: num(a.t, 0), tc: timecode(num(a.t, 0), store.project.fps) };
  } });
  /* ---------- proxy / playback compatibility ---------- */
  /**
   * Every video source that can actually reach the preview canvas: assets plus
   * the sources of live clips. A restored project or a clip added straight from a
   * path has no asset entry, and skipping those was why proxy.build reported
   * started:0 while a dead HEVC layer sat on screen.
   */
  async function proxyCandidates(explicitFile) {
    const seen = new Map();
    const push = (abs, hint) => {
      if (!abs) return;
      const p = path.resolve(abs);
      if (seen.has(p)) { if (hint) seen.set(p, { ...seen.get(p), ...hint }); return; }
      seen.set(p, { path: p, ...(hint || {}) });
    };
    if (explicitFile) {
      const abs = path.resolve(explicitFile);
      const a = store.getAsset(abs);
      push(abs, a ? { name: a.name, info: a } : null);
    } else {
      for (const a of store.assetList()) push(a.path, { name: a.name, info: a });
      for (const t of allClips(store.project)) {
        const c = t.clip;
        if (c.kind !== 'video' || !c.source) continue;
        push(c.source, { name: c.name, from: 'clip' });
      }
    }
    return [...seen.values()];
  }

  /** probe on demand so a source outside the asset map still gets a correct decision */
  async function infoFor(abs) {
    const a = store.getAsset(abs);
    if (a) return a;
    try { return await ff.probe(abs); } catch (e) { return null; }
  }

  function proxyHeightFor(info) {
    const h = (info && info.height) || 1080;
    if (h > 1440) return 720;
    if (h > 900) return 540;
    return 480;
  }

  add('proxy.status', {
    description: '查看预览代理状态：哪些视频需要代理、是否就绪、进度、失败原因。默认覆盖素材库 + 时间线上所有视频源（含不在素材库里的）。解码不了的素材（HEVC/AV1/超大分辨率/10bit）靠代理才能实时预览。',
    params: { file: 'string? 只看单个文件', includeClips: 'bool? 默认 true' },
    async handler(a) {
      const rows = [];
      const list = await proxyCandidates(a.file);
      for (const cand of list) {
        if (a.includeClips === false && !store.getAsset(cand.path)) continue;
        const info = cand.info || await infoFor(cand.path);
        const st = prox ? prox.proxyInfo(cand.path, { height: proxyHeightFor(info) }) : null;
        const storeAsset = store.getAsset(cand.path);
        rows.push({
          file: cand.path,
          name: (info && info.name) || cand.name || path.basename(cand.path),
          inLibrary: !!storeAsset,
          codec: (info && info.videoCodec) || '',
          size: info ? `${info.width}x${info.height}` : '',
          pixFmt: (info && info.pixFmt) || '',
          needsProxy: prox ? prox.needsProxy(info) : false,
          status: (st && st.status) || (storeAsset && storeAsset.proxyStatus) || 'none',
          ready: !!(st && st.exists),
          progress: st ? st.progress : 0,
          proxy: st && st.exists ? st.path : null,
          error: (st && st.error) || (storeAsset && storeAsset.proxyError) || null,
        });
      }
      return {
        count: rows.length,
        ready: rows.filter((r) => r.ready).length,
        pending: rows.filter((r) => r.needsProxy && !r.ready && r.status !== 'failed').length,
        items: rows,
      };
    },
  });
  add('proxy.build', {
    description: '为一个（或全部需要代理的）视频源构建 H.264 预览代理。解码失败或拖动卡顿时调用。可传不在素材库里的文件路径。会等到构建结束再返回最终状态。',
    params: {
      file: 'string? 省略则覆盖素材库 + 时间线上全部需要的视频源',
      height: 'int? 代理高度默认按源分辨率自动选（4K→720p）',
      force: 'bool? 已存在也重建',
      wait: 'bool? 默认 true 等构建完成；false 则立即返回',
    },
    async handler(a) {
      if (!prox) throw new Error('代理模块不可用');
      const list = await proxyCandidates(a.file);
      const started = []; const reused = []; const skipped = [];
      const runs = [];
      for (const cand of list) {
        const info = cand.info || await infoFor(cand.path);
        if (!info) { skipped.push({ file: cand.path, why: '无法探测' }); continue; }
        if (info.kind !== 'video') { skipped.push({ file: cand.path, why: '不是视频' }); continue; }
        const need = a.force || prox.needsProxy(info) || !!info.needsProxy;
        if (!need) { skipped.push({ file: cand.path, why: '可直接播放' }); continue; }
        const existing = a.force ? null : prox.resolveProxy(cand.path, { height: proxyHeightFor(info) });
        if (existing) { reused.push({ file: cand.path, proxy: existing }); continue; }
        const height = a.height || proxyHeightFor(info);
        if (a.force) prox.clearForSource(cand.path);
        const asset = store.getAsset(cand.path);
        if (asset) { asset.needsProxy = true; asset.proxyStatus = 'queued'; }
        const job = prox.ensureProxy(cand.path, ff, { sourceDuration: info.duration, height, fps: 25, ff: ff })
          .then((r) => {
            if (asset) {
              asset.proxyStatus = r && r.exists ? 'ready' : (r && r.status) || 'failed';
              asset.proxy = r && r.exists ? r.path : null;
              asset.proxyError = r && r.error ? r.error : null;
            }
            store.emit('assets', { assets: store.assetList() });
            store.emitChange('asset.proxy', cand.path);
            return {
              file: cand.path, name: (info && info.name) || cand.name,
              ok: !!(r && r.exists), proxy: r && r.exists ? r.path : null,
              status: (r && r.status) || 'failed', error: (r && r.error) || null,
              height,
            };
          });
        started.push({ file: cand.path, name: (info && info.name) || cand.name, height });
        runs.push(job);
      }
      if (a.wait === false) {
        return {
          started: started.length, queued: started, reused: reused.length, skipped: skipped.length,
          note: started.length ? '后台构建中，用 proxy.status 轮询' : (reused.length ? '已有可用代理，无需重建' : '没有需要构建的代理'),
        };
      }
      const results = await Promise.all(runs);
      store.emit('assets', { assets: store.assetList() });
      store.emitChange('asset.proxy', a.file || '*');
      return {
        started: started.length, ok: results.filter((r) => r.ok).length,
        reused: reused.length, skipped,
        items: results,
        note: results.length ? undefined
          : (reused.length ? '已有可用代理，无需重建（需要强制重建请传 force:true）' : '没有需要构建的代理'),
      };
    },
  });
  add('proxy.clear', {
    description: '清除所有已生成的代理文件（释放磁盘）。',
    params: {},
    async handler() {
      if (!prox) throw new Error('代理模块不可用');
      const r = prox.clearProxies();
      for (const as of store.assetList()) { if (as.needsProxy) { as.proxy = null; as.proxyStatus = 'none'; } }
      store.emit('assets', { assets: store.assetList() });
      store.emitChange('asset.proxy', '*');
      return r;
    },
  });
  add('media.playable', {
    description: '判断素材能否被播放器原生解码（HEVC/AV1/ProRes/10bit 等常常不行），返回建议：direct 或 proxy。',
    params: { file: 'string' },
    async handler(a) {
      const abs = path.resolve(a.file);
      const info = store.getAsset(abs) || await ff.probe(abs);
      const risky = prox ? prox.needsProxy(info) : false;
      const why = [];
      const codec = String(info.videoCodec || '').toLowerCase();
      if (codec === 'hevc' || codec === 'h265') why.push('HEVC 需要系统解码器');
      else if (codec === 'av1') why.push('AV1 解码支持有限');
      else if (codec === 'prores') why.push('ProRes 播放器不支持');
      if ((info.width || 0) * (info.height || 0) > 1920 * 1080) why.push(`${info.width}x${info.height} 超出实时预览负载`);
      if ((info.bitrate || 0) > 40e6) why.push('码率过高');
      const pf = String(info.pixFmt || '').toLowerCase();
      if (pf && !/^(yuv420p|yuvj420p|nv12)$/.test(pf)) why.push(`${pf} 预览合成器不支持`);
      return {
        file: abs, codec, width: info.width, height: info.height, bitrate: info.bitrate, pixFmt: info.pixFmt,
        recommendation: risky ? 'proxy' : 'direct', reasons: why,
        proxy: prox ? prox.proxyInfo(abs, { height: proxyHeightFor(info) }) : null,
      };
    },
  });

  add('util.llm', {
    description: '在本机把消息发给 DeepSeek(openai 兼容) chat/completions，用于自然语言→工具调用规划。key=API key 或环境变量 DEEPSEEK_API_KEY。',
    params: { key: 'string? 或 env', body: 'object {model,messages,temperature,max_tokens}', base: 'string? 默认 https://api.deepseek.com' },
    async handler(a) {
      const key = a.key || process.env.DEEPSEEK_API_KEY || '';
      if (!key) throw new Error('没有 DeepSeek key（传 args.key 或设置 DEEPSEEK_API_KEY）');
      if (!a.body || !a.body.messages) throw new Error('body.messages 缺失');
      const base = (a.base || process.env.DEEPSEEK_BASE || 'https://api.deepseek.com').replace(/\/$/, '');
      const https = require('https');
      const payload = JSON.stringify({ stream: false, max_tokens: 900, temperature: 0, ...a.body });
      return await new Promise((resolve) => {
        const u = new URL(base + '/chat/completions');
        const req = https.request({
          hostname: u.hostname, path: u.pathname, method: 'POST', timeout: 60000,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, 'Content-Length': Buffer.byteLength(payload) },
        }, (res) => {
          let d = ''; res.setEncoding('utf8');
          res.on('data', (c) => { d += c; });
          res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { resolve({ error: 'bad json from llm', raw: d.slice(0, 400) }); } });
        });
        req.on('timeout', () => { req.destroy(); resolve({ error: 'llm timeout' }); });
        req.on('error', (e) => resolve({ error: String(e.message) }));
        req.write(payload); req.end();
      });
    },
  });
  add('util.fs', {
    description: '列出目录内的媒体文件（供 AI 选择导入目标）。',
    params: { directory: 'string', recursive: 'bool?' },
    async handler(a) {
      const dir = path.resolve(a.directory);
      const exts = [...ff.VIDEO_EXT, ...ff.AUDIO_EXT, ...ff.IMAGE_EXT];
      const out = [];
      const walk = (d, depth) => {
        if (depth > 3) return;
        let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
        for (const e of ents) {
          const full = path.join(d, e.name);
          if (e.isDirectory()) { if (a.recursive) walk(full, depth + 1); continue; }
          if (exts.includes(path.extname(e.name).toLowerCase())) out.push({ path: full, name: e.name, bytes: fs.statSync(full).size });
          if (out.length > 500) return;
        }
      };
      walk(dir, 0);
      return { directory: dir, count: out.length, files: out };
    },
  });

  function invokeRaw(name, args) {
    const t = tools[name];
    if (!t) return Promise.resolve({ ok: false, error: `未知工具 ${name}`, available: Object.keys(tools) });
    return Promise.resolve()
      .then(() => t.handler(args || {}))
      .then((result) => ({ ok: true, result }))
      .catch((e) => ({ ok: false, error: String(e && e.message ? e.message : e), tool: name }));
  }
  /** invoke returns the tool payload directly and throws on failure, so every
   *  transport (IPC / TCP / HTTP / stdio) hands the caller one clean object. */
  async function invoke(name, args) {
    const r = await invokeRaw(name, args);
    if (!r.ok) { const e = new Error(r.error || `工具 ${name} 失败`); e.tool = name; e.available = r.available; throw e; }
    return r.result;
  }  function normalizeOut() { require('./project').normalize(store.project); store.emitChange('normalize', 'batch'); }
  function clampNum(v, a, b) { return Math.min(b, Math.max(a, v)); }
  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  return { tools, invoke, invokeRaw, names: () => Object.keys(tools), count: () => Object.keys(tools).length };
}

/* ---------------- helpers ---------------- */
function trackPatchParams() { return { name: 'string?', hidden: 'bool?', locked: 'bool?', muted: 'bool?', volume: 'float?' }; }
function clipPatchParams() {
  return { start: 'float?', duration: 'float?', in: 'float?', out: 'float?', speed: 'float?', volume: 'float?', opacity: 'float?', muted: 'bool?', reverse: 'bool?', fade: '{in,out}', transform: '{x,y,scale,rotation,flip}', text: 'object', effects: 'array' };
}
function timecode(sec, fps) {
  const f = Math.max(0, Math.round(sec * fps));
  const ff = f % fps; const s = Math.floor(f / fps);
  const hh = Math.floor(s / 3600); const mm = Math.floor((s % 3600) / 60); const ss = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(hh)}:${pad(mm)}:${pad(ss)}:${pad(ff)}`;
}
function parseTc(tc) {
  const parts = String(tc).split(/[:;.]/).map(Number);
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 4) return parts[0] * 3600 + parts[1] * 60 + parts[2] + parts[3] / 30;
  return Number(tc) || 0;
}
function parseSrt(text) {
  const cues = [];
  const norm = text.replace(/\r/g, '').replace(/^WEBVTT.*$/m, '');
  const blocks = norm.split(/\n{2,}/);
  const tc = (s) => parseTc(String(s).trim().replace(',', '.'));
  for (const b of blocks) {
    const m = b.match(/(\d{1,2}:\d{2}:\d{2}[.,]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[.,]\d{1,3})/);
    if (!m) continue;
    const lines = b.split('\n').filter((l) => l && !/^\d+$/.test(l.trim()) && !l.includes('-->'));
    cues.push({ start: tc(m[1]), end: tc(m[2]), text: lines.join(' ').replace(/<[^>]+>/g, '').trim() });
  }
  return cues;
}
function mergeRanges(rs) {
  if (!rs.length) return [];
  const s = rs.slice().sort((a, b) => a.from - b.from);
  const out = [s[0]];
  for (let i = 1; i < s.length; i += 1) {
    const last = out[out.length - 1];
    if (s[i].from <= last.to + 0.02) last.to = Math.max(last.to, s[i].to);
    else out.push(s[i]);
  }
  return out.map((r) => ({ from: +r.from.toFixed(3), to: +r.to.toFixed(3) }));
}
/** detectSilence via ffmpeg silencedetect; returns [{start,end}] relative to source. */
async function detectSilence(file, threshold, minDur, ff) {
  const b = ff.locateBin();
  const { execFile } = require('child_process');
  return new Promise((resolve) => {
    execFile(b.ffmpeg, ['-hide_banner', '-i', path.resolve(file), '-af', `silencedetect=noise=${threshold}dB:d=${minDur}`, '-f', 'null', '-'], { maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const txt = String(stderr || '');
      const starts = [...txt.matchAll(/silence_start:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]));
      const ends = [...txt.matchAll(/silence_end:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]));
      const out = [];
      for (let i = 0; i < starts.length; i += 1) out.push({ start: starts[i], end: ends[i] != null ? ends[i] : starts[i] + minDur });
      resolve(out);
    });
  });
}

module.exports = { buildRegistry, timecode, parseTc, parseSrt, mergeRanges };
