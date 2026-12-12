/* AI panel: DeepSeek harness bridge + local command interpreter + call log */
'use strict';

let history = [];      // chat messages
let toolList = null;

async function initAiPanel() {
  $('#btnRunCmd').addEventListener('click', runInput);
  $('#chatBox').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); runInput(); } });
  $('#btnCopyPrompt').addEventListener('click', copySystemPrompt);
  $('#quickCmds').innerHTML = '';
  const QUICK = [
    '导入 D:\\素材 里的所有视频', '列出所有片段', '在播放头分割', '删除前3秒',
    '把第1段减速到0.5倍', '全部加淡入淡出', '加片头字幕 YGCut', '改成竖屏1080x1920',
    '导出720p到桌面', '自动去掉静音', '音频归一化到-16', '用fade转场连接所有片段',
    '把最后一个片段移到最前', '给第2段加模糊', '当前状态摘要', '序列信息',
  ];
  for (const q of QUICK) $('#quickCmds').appendChild(el('button', { class: 'q-chip', text: q, onclick: () => { $('#chatBox').value = q; runInput(); } }));
  pushMsg('ai', '我是这条时间线的本地执行器。你可以：\n· 用自然语言/快捷短语下指令（内置解析器直接执行）\n· 直接粘贴 JSON-RPC 行（原样转发给内核）\n· 或让外部 DeepSeek harness 通过 TCP/HTTP 接管 —— 端点在下方。\n\n试着输入「列出所有片段」或「删除前3秒」。');
  try { toolList = await window.yg.aiTools(); $('#toolCount').textContent = (toolList.ok && toolList.result ? toolList.result.length : 0); } catch (e) { $('#toolCount').textContent = '?'; }
  const ep = await window.yg.aiEndpoints();
  if (ep.ok) { const r = ep.result; $('#aiEndpoints').textContent = `${r.tcp || '—'}  ·  ${r.http || '—'}`; $('#aiStatus').querySelector('.ai-port').textContent = r.tcp ? 'RPC ' + r.tcp.replace('tcp://', '') : 'RPC off'; }
  // DeepSeek key entry (stored locally, used by the natural-language interpreter)
  const hero = $('.ai-hero');
  if (hero && !$('#dsKeyRow')) {
    const row = el('div', { id: 'dsKeyRow', style: 'display:flex;gap:6px;margin-top:8px' }, [
      el('input', { id: 'dsKey', type: 'password', placeholder: 'DeepSeek API Key（可选，本机保存）', style: 'flex:1' }),
      el('button', { class: 'btn ghost sm', text: '保存', onclick: () => { setDeepSeekKey($('#dsKey').value); toast('已保存', 'DeepSeek Key 已存储在本机', 'ok'); } }),
    ]);
    hero.appendChild(row);
    const k = $('#dsKey'); if (k) k.value = getDeepSeekKey();
  }
  try { const lg = await window.yg.aiLog(40); if (lg.ok) { S.logs = lg.result.map((x) => ({ ts: x.ts, method: x.method, ok: x.ok, extra: x.error || '' })); renderLog(); } } catch (e) { /* ignore */ }
}
window.initAiPanel = initAiPanel;

function pushMsg(role, text, raw) {
  history.push({ role, text });
  const n = el('div', { class: `msg ${role}` });
  if (raw) n.innerHTML = text; else n.textContent = text;
  $('#chat').appendChild(n);
  $('#chat').scrollTop = $('#chat').scrollHeight;
}
window.pushMsg = pushMsg;

async function copySystemPrompt() {
  const r = await window.yg.aiHelp();
  const ep = await window.yg.aiEndpoints();
  const tcp = (ep.ok && ep.result && ep.result.tcp) ? ep.result.tcp.replace('tcp://', '') : '127.0.0.1:52717';
  const http = (ep.ok && ep.result && ep.result.http) ? ep.result.http : 'http://127.0.0.1:52718';
  const tools = toolList && toolList.result ? toolList.result : [];
  const txt = [
    '你是视频剪辑代理，通过 JSON-RPC 2.0（换行分隔）控制 YGCut。',
    `传输：TCP ${tcp}（每行一个 JSON）；或 HTTP POST ${http}/rpc {"method":"<tool>","params":{...}}`,
    '规则：先 state.get 观察，再改动；时间是秒；clip id 来自 state.get；出错就换参数重试而不是放弃。',
    '可用工具：',
    ...tools.map((t) => `- ${t.name}: ${t.description}  参数 ${JSON.stringify(t.params)}`),
    '', '内置速查：', r.ok ? r.result : '',
  ].join('\n');
  await navigator.clipboard.writeText(txt);
  toast('系统提示词已复制', `${tools.length} 个工具，可直接粘给 DeepSeek`, 'ok');
}

async function runInput() {
  const box = $('#chatBox'); const v = box.value.trim(); if (!v) return;
  box.value = ''; pushMsg('me', v);
  // raw JSON-RPC passthrough
  if (v.startsWith('{')) {
    try {
      const req = JSON.parse(v);
      const r = await window.yg.aiInvoke(req.method || req.name, req.params || req.args || {});
      pushMsg('ai', '```\n' + JSON.stringify(r.ok ? r.result : r, null, 1).slice(0, 2400) + '\n```'.replace(/```/g, ''));
      refresh(); return;
    } catch (e) { pushMsg('err', 'JSON 解析失败：' + e.message); return; }
  }
  const t0 = Date.now();
  try {
    const acts = await interpret(v);
    if (!acts.length) { pushMsg('ai', '没听懂这条指令。可以说「列出片段」「删除前3秒」「导出720p」，或点下方快捷指令。'); return; }
    const out = [];
    for (const a of acts) {
      if (a.name && a.name.startsWith('__')) { const s = await runAct(a); out.push(`✓ ${a.name.replace('__', '')} → ${shorty(s)}`); continue; }
      const r = await window.yg.aiInvoke(a.name, a.args || {});
      if (!r.ok) { out.push(`✗ ${a.name}: ${r.error}`); break; }
      const res = r.result && r.result.ok === false ? { error: r.result.error } : (r.result && r.result.result !== undefined ? r.result.result : r.result);
      out.push(`✓ ${a.name} → ${shorty(res)}`);
    }
    pushMsg('ai', out.join('\n') + `\n(${Date.now() - t0}ms)`);
    refresh();
  } catch (e) { pushMsg('err', e.message); }
}
function shorty(o) {
  const s = typeof o === 'string' ? o : JSON.stringify(o);
  return (s || 'ok').replace(/\s+/g, ' ').slice(0, 180);
}

/* ------------------------------------------------------------------ *
 *  Interpreter: prefer a real DeepSeek function-call round-trip when a
 *  key is configured; otherwise fall back to the built-in CN/EN parser.
 * ------------------------------------------------------------------ */
async function interpret(text) {
  const key = getDeepSeekKey();
  if (key) {
    try { return await viaDeepSeek(text, key); } catch (e) { pushMsg('sys', 'DeepSeek 调用失败，改用本地解析：' + e.message); }
  }
  return localParse(text);
}

function getDeepSeekKey() {
  const v = localStorage.getItem('ygcut.ds.key') || '';
  return v.trim();
}
window.setDeepSeekKey = (v) => { localStorage.setItem('ygcut.ds.key', v || ''); };

async function viaDeepSeek(text, key) {
  const state = await window.yg.getState();
  const tools = (toolList && toolList.result) || (await window.yg.aiTools()).result;
  const sys = '你是 YGCut 的剪辑代理。只输出 JSON 数组 [{"name":"工具名","args":{...}}]，不要解释、不要 markdown。时间是秒。可参考当前状态。';
  const r = await window.yg.aiInvoke('noop', {}).catch(() => null); // warm
  const body = {
    model: 'deepseek-chat',
    messages: [
      { role: 'system', content: sys + '\n工具:\n' + tools.map((t) => `${t.name}(${Object.keys(t.params || {}).join(',')}) - ${t.description}`).join('\n') },
      { role: 'user', content: `当前时间线: ${JSON.stringify({ fps: state.fps, size: [state.width, state.height], duration: state.duration, tracks: state.tracks.map((t) => ({ id: t.id, name: t.name, kind: t.kind, clips: t.clips })) })}\n\n指令: ${text}` },
    ],
    temperature: 0, max_tokens: 900, stream: false,
  };
  const res = await fetchWrap(key, body);
  const content = res.choices[0].message.content || '';
  const m = content.match(/\[[\s\S]*\]/);
  if (!m) throw new Error('模型未返回工具数组');
  const arr = JSON.parse(m[0]);
  return arr.filter((x) => x && x.name);
}
async function fetchWrap(key, body) {
  const r = await window.yg.aiInvoke('util.llm', { key, body });
  if (!r.ok) throw new Error(r.error);
  if (r.result && r.result.error) throw new Error(r.result.error);
  return r.result;
}

/* ---------------- local parser ---------------- */
const NUM = /(-?\d+(?:\.\d+)?)/;
function numIn(s, d) { const m = s.match(NUM); return m ? Number(m[1]) : d; }
function ordinalClips() { return (S.state.tracks || []).flatMap((t) => t.clips).sort((a, b) => a.start - b.start); }
function nthClip(s, dflt) {
  const m = s.match(/第\s*([0-9一二三四五六七八九十]+)\s*[段个条]/);
  if (!m) return dflt;
  const map = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  const raw = m[1]; const n = /^\d+$/.test(raw) ? Number(raw) : (map[raw] || Object.keys(map).indexOf(raw) + 1);
  const list = ordinalClips(); return list[n - 1] ? list[n - 1].id : null;
}

async function localParse(text) {
  const t = text.toLowerCase();
  const acts = [];
  const has = (...ws) => ws.some((w) => t.includes(w));

  if (has('状态', '列出', 'summary', 'list clips', '有哪些', '现在')) {
    if (has('轨道', 'track')) acts.push({ name: 'track.list' });
    else if (has('素材', 'asset')) acts.push({ name: 'media.list' });
    else if (has('序列', '项目', 'info')) acts.push({ name: 'project.info' });
    else acts.push({ name: 'timeline.summary' });
    return acts;
  }
  if (has('导入', 'import')) {
    let dir = (text.match(/([A-Za-z]:\\[^,，\s"']+)/) || [])[1] || (text.match(/[DdCc]:\\[^\s"']+/) || [])[0];
    if (dir) { acts.push({ name: 'media.import', args: { directory: dir.replace(/\\$/, '') } }); return acts; }
    acts.push({ name: '__pick_files' }); return acts;
  }
  if (has('删除前', '去掉前', 'cut first', 'trim head')) {
    const s = numIn(text, 3); acts.push({ name: 'edit.cutRange', args: { from: 0, to: s } }); return acts;
  }
  if (has('删除后', '去掉尾', 'trim tail')) {
    const s = numIn(text, 3); acts.push({ name: 'edit.cutRange', args: { from: Math.max(0, (S.state.duration || 0) - s), to: S.state.duration || 0 } }); return acts;
  }
  if (has('静音', 'silence') && has('去', '删', 'remove', 'auto')) { acts.push({ name: 'edit.removeSilence', args: { clip: 'all', threshold: -40, minSilence: 0.5 } }); return acts; }
  if (has('归一化', 'normalize', '响度统一')) { acts.push({ name: 'audio.normalize', args: { target: numIn(text.match(/-?\d+\s*(?:lufs|dB)/i) || text, -16) } }); return acts; }
  if (has('淡入', '淡出', 'fade')) {
    const fi = /淡入\s*([\d.]+)/.exec(text); const fo = /淡出\s*([\d.]+)/.exec(text);
    const id = nthClip(text, null);
    acts.push({ name: 'audio.fade', args: { clip: id || (S.sel.size ? Array.from(S.sel) : 'all'), fadeIn: fi ? Number(fi[1]) : 0.6, fadeOut: fo ? Number(fo[1]) : 0.6 } });
    return acts;
  }
  if (has('转场', 'transition')) {
    const map = { 淡化: 'fade', 溶解: 'dissolve', 擦除: 'wipeleft', 滑动: 'slideleft', 圆形: 'circleopen', 像素: 'pixelize', fade: 'fade' };
    const type = Object.keys(map).find((k) => text.includes(k)) ? map[Object.keys(map).find((k) => text.includes(k))] : 'fade';
    acts.push({ name: 'transition.add', args: { clip: nthClip(text, S.sel.size ? Array.from(S.sel) : 'all'), type, duration: numIn(text.match(/(\d+\.?\d*)\s*秒/), 0.6) } });
    return acts;
  }
  if (has('模糊', 'blur')) { acts.push({ name: 'effect.apply', args: { clip: nthClip(text, S.sel.size ? Array.from(S.sel) : 'all'), type: 'blur', params: { radius: numIn(text, 8) } } }); return acts; }
  if (has('黑白', 'grayscale')) { acts.push({ name: 'effect.apply', args: { clip: nthClip(text, 'all'), type: 'grayscale' } }); return acts; }
  if (has('锐化', 'sharpen')) { acts.push({ name: 'effect.apply', args: { clip: nthClip(text, 'all'), type: 'sharpen', params: { amount: numIn(text, 0.6) } } }); return acts; }
  if (has('复古', 'sepia')) { acts.push({ name: 'effect.apply', args: { clip: nthClip(text, 'all'), type: 'sepia' } }); return acts; }
  if (has('暗角', 'vignette')) { acts.push({ name: 'effect.apply', args: { clip: nthClip(text, 'all'), type: 'vignette' } }); return acts; }
  if (has('慢', '减速', '0.5倍', 'slow')) { const sp = numIn(text.match(/([\d.]+)\s*倍/), 0.5); acts.push({ name: 'edit.speedRamp', args: { clip: nthClip(text, S.sel.size ? Array.from(S.sel) : 'all'), speed: clamp(sp, 0.1, 1) } }); return acts; }
  if (has('快进', '加速', '2倍', 'speed up')) { const sp = numIn(text.match(/([\d.]+)\s*倍/), 2); acts.push({ name: 'edit.speedRamp', args: { clip: nthClip(text, S.sel.size ? Array.from(S.sel) : 'all'), speed: clamp(sp, 1, 8) } }); return acts; }
  if (has('分割', '切开', 'split', '切断')) { acts.push({ name: 'clip.split', args: { mode: 'all', time: S.playhead } }); return acts; }
  if (has('删除', '删掉', '去掉这段', 'delete', 'remove clip')) {
    const id = nthClip(text, null);
    if (id) { acts.push({ name: 'clip.remove', args: { clip: id } }); return acts; }
    acts.push({ name: 'clip.remove', args: { clip: S.sel.size ? Array.from(S.sel) : 'all' } }); return acts;
  }
  if (has('竖屏', '9:16', '1080x1920', 'vertical')) { acts.push({ name: 'settings.set', args: { width: 1080, height: 1920 } }); return acts; }
  if (has('横屏', '16:9', '1920x1080', '1080p')) { acts.push({ name: 'settings.set', args: { width: 1920, height: 1080 } }); return acts; }
  if (has('720p')) { acts.push({ name: 'settings.set', args: { width: 1280, height: 720 } }); return acts; }
  if (has('60帧', '60fps')) { acts.push({ name: 'settings.set', args: { fps: 60 } }); return acts; }
  if (has('30帧', '30fps')) { acts.push({ name: 'settings.set', args: { fps: 30 } }); return acts; }
  if (has('字幕', 'subtitle', 'srt')) {
    const srt = (text.match(/([A-Za-z]:\\[^\s"']+\.(?:srt|vtt))/i) || [])[1];
    if (srt) { acts.push({ name: 'text.fromSrt', args: { file: srt } }); return acts; }
    const q = /["“『「]([^"”』」]+)["”』」]/.exec(text) || text.match(/[:：]\s*(.+)$/);
    acts.push({ name: 'text.add', args: { content: (q ? q[1] : '字幕').trim(), start: S.playhead, duration: numIn(text.match(/(\d+\.?\d*)\s*秒/), 3), fontSize: 76, stroke: { width: 4, color: '#000000' } } });
    return acts;
  }
  if (has('片头', 'intro')) { acts.push({ name: 'preset.intro', args: { title: (text.match(/[「"“]([^」"”]+)[」"”]/) || [])[1] || 'YGCut', duration: 3 } }); return acts; }
  if (has('片尾', 'outro', 'the end')) { acts.push({ name: 'preset.outro', args: { text: 'THE END', duration: 3 } }); return acts; }
  if (has('导出', '渲染', 'export', '生成视频')) {
    const prof = t.includes('gif') ? 'gif-preview' : t.includes('mp3') || t.includes('音频') ? 'mp3' : t.includes('4k') ? 'h265-4k' : (t.includes('720') ? 'h264-720p' : t.includes('1080') ? 'h264-1080p' : 'h264-source');
    const out = (text.match(/([A-Za-z]:\\[^\s"']+\.\w+)/) || [])[1];
    acts.push({ name: '__watch_export', args: { profile: prof, output: out || undefined } });
    return acts;
  }
  if (has('移到', '挪到', '放到', 'move to')) { acts.push({ name: 'clip.move', args: { clip: nthClip(text, S.sel.size ? Array.from(S.sel)[0] : null), start: numIn(text, 0) } }); return acts; }
  if (has('最前', '移到开头', 'to start')) { acts.push({ name: 'clip.move', args: { clip: nthClip(text, S.sel.size ? Array.from(S.sel)[0] : null), start: 0 } }); return acts; }
  if (has('末尾', '追到结尾', 'to end')) { acts.push({ name: 'clip.move', args: { clip: nthClip(text, S.sel.size ? Array.from(S.sel)[0] : null), to: 'end' } }); return acts; }
  if (has('标记', 'marker')) { acts.push({ name: 'marker.add', args: { time: S.playhead, label: text.slice(0, 14) } }); return acts; }
  if (has('撤销', 'undo')) { return [{ name: 'history.undo' }]; }
  if (has('重做', 'redo')) { return [{ name: 'history.redo' }]; }
  if (has('播放')) { return [{ name: 'transport.play', args: { state: 'play' } }]; }
  if (has('暂停')) { return [{ name: 'transport.play', args: { state: 'pause' } }]; }
  if (has('跳到', 'seek', '定位到')) { acts.push({ name: 'transport.seek', args: { t: numIn(text, 0) } }); return acts; }
  if (has('新建', '清空')) { return [{ name: 'project.new', args: {} }]; }
  if (has('保存')) { return [{ name: 'project.save' }]; }
  return acts;
}
window.localParse = localParse;

/* special local actions */
async function runAct(a) {
  if (a.name === '__pick_files') { const r = await window.yg.pickMedia(); return { imported: (r.result && r.result.imported || []).length }; }
  if (a.name === '__watch_export') {
    // starts exactly ONE export job, then polls it to completion
    const r = await window.yg.exportStart(a.args || { profile: 'h264-source' });
    if (!r.ok || !r.result) throw new Error(r.error || '导出启动失败');
    if (r.result.cancelled) return { status: 'cancelled' };
    const job = r.result.jobId;
    for (let i = 0; i < 900; i += 1) {
      await new Promise((res) => setTimeout(res, 900));
      const q = await window.yg.exportStatus(job);
      if (!q || !q.ok) break;
      if (q.result.status !== 'running') return q.result;
    }
    return { jobId: job, status: 'timeout' };
  }
  return null;
}

/* ---------------- log ---------------- */
function renderLog() {
  const box = $('#logList'); if (!box) return;
  box.innerHTML = '';
  const rows = S.logs.slice(-70).reverse();
  for (const l of rows) {
    box.appendChild(el('div', { class: `log-item${l.ok ? '' : ' bad'}` }, [
      el('span', { class: 'lt', text: new Date(l.ts).toLocaleTimeString('zh-CN', { hour12: false }) }),
      el('div', {}, [el('span', { class: 'lm', html: `<b>${l.method}</b>` }), l.extra ? el('div', { class: 'lms', text: l.extra }) : null]),
    ]));
  }
}
window.renderLog = renderLog;
