'use strict';
/* Reproduce the user's exact flow with the real 4K HEVC file. */
const http = require('http'); const path = require('path'); const fs = require('fs');
const FILE = process.argv[2];
function rpc(method, params) {
  return new Promise((res, rej) => {
    const d = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: params || {} });
    const r = http.request({ host: '127.0.0.1', port: 52718, path: '/rpc', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(d) }, timeout: 300000 },
      (x) => { let b = ''; x.on('data', (c) => { b += c; }); x.on('end', () => { try { const o = JSON.parse(b); o.error ? rej(new Error(o.error.message)) : res(o.result); } catch (e) { rej(e); } }); });
    r.on('error', rej); r.end(d);
  });
}
(async () => {
  const t0 = Date.now();
  const info = await rpc('media.probe', { file: FILE });
  console.log('probe:', info.kind, info.width + 'x' + info.height, 'fps', info.fps, 'dur', info.duration, 'audio', info.hasAudio, `(${Date.now() - t0}ms)`);

  const t1 = Date.now();
  const imp = await rpc('media.import', { files: [FILE] });
  console.log('import ok', imp.imported, imp.assets[0].name, `(${Date.now() - t1}ms)`);

  const t2 = Date.now();
  const th = await rpc('media.thumbnails', { file: FILE, count: 20 });
  console.log('thumbnails:', th.count, 'frames in', Date.now() - t2, 'ms');

  const c = await rpc('clip.add', { source: FILE, start: 0 });
  console.log('clip.add ->', JSON.stringify(c));
  const st = await rpc('state.get');
  const clip = st.tracks[0].clips[0];
  console.log('stored clip:', JSON.stringify({ kind: clip.kind, source: clip.source, dur: clip.duration, in: clip.in, out: clip.out, sw: clip.sourceWidth, sh: clip.sourceHeight, sdur: clip.sourceDuration }));
  console.log('project size:', st.width + 'x' + st.height, 'fps', st.fps, 'dur', st.duration);

  const f = await rpc('export.frame', { t: 5 });
  console.log('export.frame mode', f.mode, 'bytes', Math.round(((f.dataUrl || '').length * 3) / 4), f.error || '');
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
