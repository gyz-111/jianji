/* inspector: properties for the selected clip(s) / track / sequence */
'use strict';

let lastSig = '';

async function renderInspector() {
  const box = $('#inspector'); if (!box || !S.state) return;
  const ids = Array.from(S.sel);
  const sig = ids.join(',') + '|' + (S.state.revision || 0) + '|' + (ids.length === 1 ? JSON.stringify(clipSig(ids[0])) : '');
  if (sig === lastSig) return;
  lastSig = sig;

  if (ids.length === 0 && S.trackSel.size === 0) return renderSequence(box);
  if (ids.length === 0 && S.trackSel.size) return renderTrack(box, Array.from(S.trackSel)[0]);
  if (ids.length > 1) return renderMulti(box, ids);
  return renderClip(box, ids[0]);
}
window.renderInspector = renderInspector;

function clipSig(id) {
  for (const t of S.state.tracks || []) { const c = t.clips.find((x) => x.id === id); if (c) return { s: c.start, d: c.duration, v: c.volume, o: c.opacity, sp: c.speed, e: (c.effects || []).length }; }
  return null;
}
function getClip(id) {
  for (const t of S.state.tracks || []) { const c = t.clips.find((x) => x.id === id); if (c) return { c, t }; }
  return null;
}

function sec(title, bodyEl, open) {
  const s = el('div', { class: `sec${open === false ? ' closed' : ''}` });
  const h = el('div', { class: 'sec-h' }, [el('span', { text: title }), el('span', { class: 'chev', text: '▾' })]);
  const b = el('div', { class: 'sec-b' });
  h.addEventListener('click', () => s.classList.toggle('closed'));
  b.appendChild(bodyEl); s.appendChild(h); s.appendChild(b);
  return s;
}
function grid(rows) { const g = el('div', { class: 'fld-grid' }); rows.forEach((r) => g.appendChild(r)); return g; }
function grid3(rows) { const g = el('div', { class: 'fld-grid3' }); rows.forEach((r) => g.appendChild(r)); return g; }
function fld(label, input) { return el('label', { class: 'fld' }, [el('span', { text: label }), input]); }
function txt(label, key, val, opts) {
  const i = el('input', { value: val == null ? '' : val, type: opts && opts.type || 'text', min: opts && opts.min, max: opts && opts.max, step: opts && opts.step });
  i.addEventListener('change', async () => { await opts.apply(i.value); });
  return fld(label, i);
}
function slider(label, val, min, max, step, apply) {
  const row = el('div', { class: 'sl-row' });
  const n = el('span', { class: 'num', text: String(Math.round(val * 100) / 100) });
  const i = el('input', { type: 'range', min, max, step, value: val });
  i.addEventListener('input', () => { n.textContent = String(Math.round(i.value * 100) / 100); });
  i.addEventListener('change', async () => { await apply(Number(i.value)); });
  row.appendChild(el('label', { text: label })); row.appendChild(i); row.appendChild(n);
  return row;
}

/* ---------- sequence ---------- */
async function renderSequence(box) {
  box.innerHTML = '';
  const st = S.state;
  const wrap = el('div', { style: 'display:flex;flex-direction:column;gap:9px' });
  wrap.appendChild(grid([
    txt('名称', 'name', st.name, { apply: (v) => api('settings.set', { name: v }) }),
    txt('帧率', 'fps', st.fps, { type: 'number', min: 1, max: 240, apply: (v) => api('settings.set', { fps: Number(v) }) }),
  ]));
  wrap.appendChild(grid([
    txt('宽度', 'w', st.width, { type: 'number', apply: (v) => api('settings.set', { width: Number(v) }) }),
    txt('高度', 'h', st.height, { type: 'number', apply: (v) => api('settings.set', { height: Number(v) }) }),
  ]));
  const pres = el('div', { class: 'chips' });
  [['1080p', 1920, 1080], ['720p', 1280, 720], ['4K', 3840, 2160], ['竖屏9:16', 1080, 1920], ['方形1:1', 1080, 1080], ['电影2.39:1', 1920, 804]].forEach(([n, w, h]) => {
    pres.appendChild(el('button', { class: 'chip', text: n, onclick: async () => { await api('settings.set', { width: w, height: h }); toast('序列已切换', `${w}×${h}`); refresh(); } }));
  });
  wrap.appendChild(el('div', { class: 'fld' }, [el('span', { text: '分辨率预设' }), pres]));
  const bg = el('input', { type: 'color', class: 'color-sw', value: st.background || '#000000' });
  bg.addEventListener('change', async () => { await api('settings.set', { background: bg.value }); refresh(); });
  wrap.appendChild(fld('背景色', bg));
  wrap.appendChild(slider('主音量', st.masterVolume, 0, 2, 0.01, (v) => api('settings.set', { volume: v })));
  box.appendChild(sec('序列设置', wrap));

  const info = el('div', { style: 'display:flex;flex-direction:column;gap:6px' });
  info.appendChild(el('div', { class: 'hdr-line' }, [el('span', { text: '总时长' }), el('b', { text: fmtT(st.duration), style: 'color:var(--acc-2)' })]));
  info.appendChild(el('div', { class: 'hdr-line' }, [el('span', { text: '轨道 / 片段' }), el('b', { text: `${st.tracks.length} / ${st.tracks.reduce((a, t) => a + t.clipCount, 0)}` })]));
  info.appendChild(el('div', { class: 'hdr-line' }, [el('span', { text: '素材 / 标记' }), el('b', { text: `${st.assets.length} / ${st.markers.length}` })]));
  info.appendChild(el('div', { class: 'hdr-line' }, [el('span', { text: '项目路径' }), el('b', { text: st.path ? '已保存' : '未保存', style: `color:${st.path ? 'var(--ok)' : 'var(--tx-3)'}` })]));
  box.appendChild(sec('统计', info, false));

  const quick = el('div', { class: 'chips' });
  [['竖屏短视频', async () => { await api('preset.verticalShorts', {}); }],
   ['添加片头', async () => { await api('preset.intro', { title: 'YGCut', subtitle: 'AI 自动剪辑', duration: 3 }); }],
   ['添加片尾', async () => { await api('preset.outro', { text: 'THE END' }); }],
   ['一键去静音', async () => { toast('正在分析静音段…', '取决于素材长度'); await api('edit.removeSilence', { clip: 'all' }); }],
   ['音频归一化', async () => { await api('audio.normalize', { target: -16 }); }],
  ].forEach(([n, fn]) => quick.appendChild(el('button', { class: 'chip', text: n, onclick: async () => { await fn(); toast('完成', n, 'ok'); refresh(); } })));
  box.appendChild(sec('快捷操作', quick));

  const tips = el('div', { style: 'font-size:11.5px;line-height:1.7;color:var(--tx-2)' });
  tips.innerHTML = '在时间轴点选片段即可编辑属性。<br>拖拽素材库条目到轨道上放置。<br><b style="color:var(--acc-2)">AI 助手</b>标签里可以直接给自然语言指令。';
  box.appendChild(sec('提示', tips, false));
}

/* ---------- track ---------- */
function renderTrack(box, id) {
  const t = (S.state.tracks || []).find((x) => x.id === id); if (!t) return renderSequence(box);
  box.innerHTML = '';
  const w = el('div', { style: 'display:flex;flex-direction:column;gap:9px' });
  w.appendChild(txt('轨道名称', 'tn', t.name, { apply: (v) => api('track.update', { track: id, name: v }) }));
  w.appendChild(slider('音量', t.volume, 0, 2, 0.01, (v) => api('track.update', { track: id, volume: v })));
  const ch = el('div', { class: 'chips' });
  [['隐藏', 'hidden'], ['静音', 'muted'], ['锁定', 'locked']].forEach(([n, k]) => ch.appendChild(el('button', { class: `chip${t[k] ? ' on' : ''}`, text: n, onclick: async () => { await api('track.update', { track: id, [k]: !t[k] }); refresh(); } })));
  w.appendChild(fld('开关', ch));
  w.appendChild(el('div', { class: 'row-inline' }, [
    el('button', { class: 'btn sm', text: '上方插轨', onclick: async () => { await api('track.add', { kind: t.kind, at: t.index }); refresh(); } }),
    el('button', { class: 'btn sm danger', text: '删除轨道', onclick: async () => { await api('track.remove', { track: id }); S.trackSel.clear(); refresh(); toast('轨道已删除', t.name); } }),
  ]));
  box.appendChild(sec(`轨道 · ${t.clips.length} 个片段`, w));
}

/* ---------- multi ---------- */
function renderMulti(box, ids) {
  box.innerHTML = '';
  const w = el('div', { style: 'display:flex;flex-direction:column;gap:10px' });
  w.appendChild(el('div', { class: 'hdr-line' }, [el('span', { text: '已选中' }), el('b', { text: ids.length + ' 个片段' })]));
  w.appendChild(slider('统一音量', 1, 0, 2, 0.01, async (v) => { await api('audio.volume', { scope: 'clip', id: ids, value: v }); refresh(); }));
  w.appendChild(slider('统一速度', 1, 0.1, 4, 0.05, async (v) => { await api('edit.speedRamp', { clip: ids, speed: v }); refresh(); }));
  w.appendChild(slider('统一透明度', 1, 0, 1, 0.01, async (v) => { for (const id of ids) await api('clip.update', { clip: id, opacity: v }); refresh(); }));
  const gap = el('div', { class: 'chips' });
  [['串接排序', async () => { let cur = 0; const list = ids.map((i) => getClip(i)).filter(Boolean).sort((a, b) => a.c.start - b.c.start); for (const { c } of list) { await api('clip.move', { clip: c.id, start: cur }); cur += c.duration; } }],
   ['全部淡入淡出', async () => { await api('audio.fade', { clip: ids, fadeIn: 0.5, fadeOut: 0.5 }); }],
   ['加交叉转场', async () => { await api('transition.add', { clip: ids, type: 'fade', duration: 0.6 }); }],
   ['清空特效', async () => { await api('effect.clear', { clip: ids }); }],
   ['删除', async () => { await api('clip.remove', { clip: ids }); S.sel.clear(); }],
  ].forEach(([n, fn]) => gap.appendChild(el('button', { class: 'chip', text: n, onclick: async () => { await fn(); refresh(); } })));
  w.appendChild(fld('批量操作', gap));
  box.appendChild(sec('多选', w));
}

/* ---------- single clip ---------- */
function renderClip(box, id) {
  const f = getClip(id); if (!f) return renderSequence(box);
  const { c, t } = f;
  box.innerHTML = '';
  const th = (S.state.height || 1080);

  /* --- identity --- */
  const head = el('div', { style: 'display:flex;flex-direction:column;gap:8px' });
  head.appendChild(txt('名称', 'cn', c.name, { apply: (v) => api('clip.update', { clip: id, name: v }) }));
  head.appendChild(el('div', { class: 'hdr-line' }, [el('span', { text: '类型 / 轨道' }), el('b', { text: `${c.kind} · ${t.name}` })]));
  if (c.source) head.appendChild(el('div', { style: 'display:flex;gap:6px' }, [
    el('button', { class: 'btn sm ghost', text: '在文件夹中显示', onclick: () => window.yg.reveal(c.source) }),
    el('button', { class: 'btn sm ghost', text: '打开文件', onclick: () => window.yg.openFile(c.source) }),
  ]));
  box.appendChild(sec('片段', head));

  /* --- timing --- */
  const tm = el('div', { style: 'display:flex;flex-direction:column;gap:9px' });
  tm.appendChild(grid3([
    txt('入点 s', 'st', c.start, { type: 'number', step: 0.01, min: 0, apply: (v) => api('clip.trim', { clip: id, start: Number(v) }) }),
    txt('时长', 'du', c.duration, { type: 'number', step: 0.01, min: 0.04, apply: (v) => api('clip.trim', { clip: id, duration: Number(v) }) }),
    txt('出点', 'en', +(c.start + c.duration).toFixed(3), { type: 'number', step: 0.01, apply: (v) => api('clip.trim', { clip: id, end: Number(v) }) }),
  ]));
  if (c.kind === 'video' || c.kind === 'audio') {
    tm.appendChild(grid([
      txt('素材入点', 'in', c.in, { type: 'number', step: 0.01, min: 0, apply: (v) => api('clip.trim', { clip: id, in: Number(v) }) }),
      txt('速度', 'sp', c.speed, { type: 'number', step: 0.05, min: 0.05, max: 8, apply: (v) => api('edit.speedRamp', { clip: id, speed: Number(v) }) }),
    ]));
    const sp = el('div', { class: 'chips' });
    [[0.25, '0.25x'], [0.5, '0.5x'], [1, '1x'], [1.5, '1.5x'], [2, '2x'], [4, '4x']].forEach(([v, n]) => sp.appendChild(el('button', { class: `chip${c.speed === v ? ' on' : ''}`, text: n, onclick: async () => { await api('edit.speedRamp', { clip: id, speed: v }); refresh(); } })));
    tm.appendChild(fld('倍速预设', sp));
    tm.appendChild(el('div', { class: 'chips' }, [
      el('button', { class: `chip${c.reverse ? ' on' : ''}`, text: '倒放', onclick: async () => { await api('clip.update', { clip: id, reverse: !c.reverse }); refresh(); } }),
      el('button', { class: 'chip', text: '⌘ 在播放头分割', onclick: async () => { await api('clip.split', { clip: id, time: S.playhead }).catch((e) => toast('无法分割', e.message, 'warn')); refresh(); } }),
    ]));
  }
  box.appendChild(sec('时间与速度', tm));

  /* --- transform --- */
  const tf = c.transform || {};
  const tr = el('div', { style: 'display:flex;flex-direction:column;gap:8px' });
  tr.appendChild(slider('缩放', tf.scale || 1, 0.05, 4, 0.01, (v) => api('clip.update', { clip: id, transform: { scale: v } })));
  tr.appendChild(slider('旋转 °', tf.rotation || 0, -180, 180, 1, (v) => api('clip.update', { clip: id, transform: { rotation: v } })));
  tr.appendChild(slider('水平位移', tf.x || 0, -th * 2, th * 2, 1, (v) => api('clip.update', { clip: id, transform: { x: v } })));
  tr.appendChild(slider('垂直位移', tf.y || 0, -th, th, 1, (v) => api('clip.update', { clip: id, transform: { y: v } })));
  tr.appendChild(el('div', { class: 'chips' }, [
    el('button', { class: `chip${tf.flip ? ' on' : ''}`, text: '水平翻转', onclick: async () => { await api('clip.update', { clip: id, transform: { flip: !tf.flip } }); refresh(); } }),
    el('button', { class: 'chip', text: '铺满画面', onclick: async () => { await api('clip.update', { clip: id, transform: { scale: 1, x: 0, y: 0, rotation: 0 } }); refresh(); } }),
    el('button', { class: 'chip', text: '居中缩小', onclick: async () => { await api('clip.update', { clip: id, transform: { scale: 0.62 } }); refresh(); } }),
  ]));
  box.appendChild(sec(c.kind === 'text' ? '位置' : '画面变换', tr, c.kind === 'text'));

  /* --- opacity & fades --- */
  const op = el('div', { style: 'display:flex;flex-direction:column;gap:8px' });
  op.appendChild(slider('不透明度', c.opacity == null ? 1 : c.opacity, 0, 1, 0.01, (v) => api('clip.update', { clip: id, opacity: v })));
  op.appendChild(slider('淡入 s', (c.fade || {}).in || 0, 0, Math.max(0.1, c.duration), 0.05, (v) => api('clip.update', { clip: id, fade: { in: v, out: (c.fade || {}).out || 0 } })));
  op.appendChild(slider('淡出 s', (c.fade || {}).out || 0, 0, Math.max(0.1, c.duration), 0.05, (v) => api('clip.update', { clip: id, fade: { in: (c.fade || {}).in || 0, out: v } })));
  box.appendChild(sec('透明与淡变', op));

  /* --- audio --- */
  if (c.kind === 'video' || c.kind === 'audio') {
    const au = el('div', { style: 'display:flex;flex-direction:column;gap:8px' });
    au.appendChild(slider('音量', c.volume == null ? 1 : c.volume, 0, 2, 0.01, (v) => api('clip.update', { clip: id, volume: v })));
    au.appendChild(el('div', { class: 'chips' }, [
      el('button', { class: `chip${c.muted ? ' on' : ''}`, text: '静音', onclick: async () => { await api('audio.mute', { scope: 'clip', id, muted: !c.muted }); refresh(); } }),
      el('button', { class: 'chip', text: '测量响度', onclick: async () => { const r = await api('audio.loudness', { file: id }); toast('响度', `综合 ${r.integrated == null ? '?' : r.integrated.toFixed(1)} LUFS · LRA ${r.lra == null ? '?' : r.lra.toFixed(1)} · 峰值 ${r.peak == null ? '?' : r.peak.toFixed(1)} dB`, 'ok', 5200); } }),
      el('button', { class: 'chip', text: '归一化到 -16', onclick: async () => { await api('audio.normalize', { target: -16 }); refresh(); } }),
    ]));
    box.appendChild(sec('音频', au));
  }

  /* --- text editor --- */
  if (c.kind === 'text') {
    const tx = c.text || {};
    const te = el('div', { style: 'display:flex;flex-direction:column;gap:8px' });
    const ta = el('textarea', { rows: 3, placeholder: '字幕内容…' }); ta.value = tx.content || '';
    ta.addEventListener('change', () => api('clip.update', { clip: id, text: { content: ta.value } }));
    te.appendChild(fld('内容', ta));
    te.appendChild(grid([
      txt('字号', 'fs', tx.fontSize || 64, { type: 'number', min: 6, max: 600, apply: (v) => api('clip.update', { clip: id, text: { fontSize: Number(v) } }) }),
      (() => { const s = el('select'); ['left', 'center', 'right'].forEach((o) => s.appendChild(el('option', { value: o, text: o === 'left' ? '左对齐' : o === 'center' ? '居中' : '右对齐', selected: (tx.align || 'center') === o }))); s.addEventListener('change', () => api('clip.update', { clip: id, text: { align: s.value } })); return fld('对齐', s); })(),
    ]));
    const cc = el('input', { type: 'color', class: 'color-sw', value: tx.color || '#ffffff' });
    cc.addEventListener('change', () => api('clip.update', { clip: id, text: { color: cc.value } }));
    te.appendChild(fld('颜色', cc));
    const sty = el('div', { class: 'chips' });
    [['顶部字幕', () => api('clip.update', { clip: id, text: { y: Math.round((S.state.height || 1080) * 0.14), x: Math.round((S.state.width || 1920) / 2), align: 'center' } })],
     ['底部字幕', () => api('clip.update', { clip: id, text: { y: Math.round((S.state.height || 1080) * 0.86), x: Math.round((S.state.width || 1920) / 2), align: 'center' } })],
     ['大标题', () => api('clip.update', { clip: id, text: { fontSize: 150, y: Math.round((S.state.height || 1080) / 2) } })],
     ['加描边', () => api('clip.update', { clip: id, text: { stroke: { width: 4, color: '#000000' } } })],
     ['加底条', () => api('clip.update', { clip: id, text: { bg: { color: '#000000', opacity: 0.55, pad: 18 } } })],
    ].forEach(([n, fn]) => sty.appendChild(el('button', { class: 'chip', text: n, onclick: async () => { await fn(); refresh(); } })));
    te.appendChild(fld('样式预设', sty));
    box.appendChild(sec('文字 / 字幕', te));
  }

  /* --- effects --- */
  const ef = el('div', { style: 'display:flex;flex-direction:column;gap:9px' });
  const tags = el('div', { class: 'tag-row' });
  if ((c.effects || []).length) {
    for (const e of c.effects) tags.appendChild(el('span', { class: 'tag' }, [el('b', { text: (window.FX_META[e.type] || [e.type])[0] || e.type }), el('span', { class: 'x', text: '×', onclick: async () => { await api('effect.apply', { clip: id, type: e.type, remove: true }); refresh(); } })]));
  } else tags.appendChild(el('span', { style: 'color:var(--tx-3);font-size:11px', text: '无特效' }));
  ef.appendChild(fld('已应用', tags));
  const chips = el('div', { class: 'chips' });
  for (const k of Object.keys(window.FX_META || {})) chips.appendChild(el('button', { class: `chip${(c.effects || []).some((e) => e.type === k) ? ' on' : ''}`, text: window.FX_META[k][0], onclick: async () => { await api('effect.apply', { clip: id, type: k, params: {} }); refresh(); } }));
  ef.appendChild(fld('一键特效', chips));
  box.appendChild(sec('特效', ef));

  /* --- transition --- */
  const tn = el('div', { style: 'display:flex;flex-direction:column;gap:8px' });
  const cur = c.transitionOut;
  tn.appendChild(el('div', { class: 'hdr-line' }, [el('span', { text: '当前转场' }), el('b', { text: cur ? `${window.TR_META[cur.type] || cur.type} · ${cur.duration}s` : '无' })]));
  const tc2 = el('div', { class: 'chips' });
  for (const k of ['fade', 'dissolve', 'wipeleft', 'wiperight', 'smoothleft', 'circleopen', 'radial', 'pixelize']) tc2.appendChild(el('button', { class: `chip${cur && cur.type === k ? ' on' : ''}`, text: window.TR_META[k] || k, onclick: async () => { await api('transition.add', { clip: id, type: k, duration: (cur && cur.duration) || 0.6 }); refresh(); } }));
  tn.appendChild(fld('选择', tc2));
  tn.appendChild(el('button', { class: 'btn sm ghost', text: '移除转场', onclick: async () => { await api('transition.remove', { clip: id }); refresh(); } }));
  box.appendChild(sec('转场（到下一段）', tn, false));

  /* --- danger --- */
  const dz = el('div', { class: 'row-inline' });
  dz.appendChild(el('button', { class: 'btn sm', text: '定位到片段', onclick: () => seek(c.start) }));
  dz.appendChild(el('button', { class: 'btn sm danger', text: '删除片段', onclick: () => deleteSelected() }));
  box.appendChild(sec('操作', dz, false));
}
