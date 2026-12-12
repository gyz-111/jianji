'use strict';
/* End-to-end: drive the LIVE GUI process entirely over HTTP + TCP RPC. */
const http = require('http'); const net = require('net'); const path = require('path'); const fs = require('fs');
const T = path.join(process.env.TEMP, 'ygcut-smoke');
const V1 = path.join(T, 'v1.mp4'); const A1 = path.join(T, 'a1.mp3'); const IMG = path.join(T, 'img.png');

function post(p, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const r = http.request({ host: '127.0.0.1', port: 52718, path: p, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, timeout: 240000 },
      (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(new Error('bad json: ' + b.slice(0, 200))); } }); });
    r.on('error', reject); r.on('timeout', () => { r.destroy(); reject(new Error('timeout')); });
    r.end(data);
  });
}
const rpc = async (method, params) => { const o = await post('/rpc', { jsonrpc: '2.0', id: Date.now(), method, params: params || {} }); if (o.error) throw new Error(method + ': ' + o.error.message + ' ' + JSON.stringify(o.error.data || '')); return o.result; };

(async () => {
  console.log('health', JSON.stringify(await new Promise((res, rej) => { http.get('http://127.0.0.1:52718/health', (r) => { let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => res(JSON.parse(b))); }).on('error', rej); })));

  await rpc('project.new', { name: 'E2E RPC Demo', fps: 30, resolution: '640x360' });
  const imp = await rpc('media.import', { files: [V1, A1, IMG] });
  console.log('imported', imp.imported);

  const b = await rpc('batch.run', { stopOnError: false, calls: [
    { name: 'clip.add', args: { source: V1, start: 0 } },
    { name: 'clip.add', args: { source: V1, start: 2, in: 2 } },
    { name: 'clip.add', args: { source: IMG, kind: 'image', start: 3.2, duration: 1.6 } },
    { name: 'text.add', args: { content: 'AI CONTROLLED', start: 3.4, duration: 2.6, fontSize: 58, color: '#ffd166', stroke: { width: 4, color: '#000000' } } },
    { name: 'clip.add', args: { source: A1, kind: 'audio', track: 1, start: 0, duration: 5 } },
    { name: 'transition.add', args: { clip: 'all', type: 'fade', duration: 0.5 } },
    { name: 'effect.apply', args: { clip: 'all', type: 'vignette', params: {} } },
    { name: 'audio.fade', args: { clip: 'all', fadeIn: 0.4, fadeOut: 0.5 } },
    { name: 'marker.add', args: { time: 4, label: 'beat' } },
  ] });
  console.log('batch executed', b.executed, 'failed', b.failed, b.failed ? b.results.filter((x) => !x.ok).map((x) => x.name + ':' + x.error) : '');

  const st = await rpc('state.get');
  console.log('state tracks', st.tracks.length, 'clips', st.tracks.reduce((a, t) => a + t.clips.length, 0), 'dur', st.duration);

  const fr = await rpc('export.frame', { t: 4.2 });
  console.log('frame@4.2', fr.mode, 'png bytes', Math.round((fr.dataUrl || '').length * 0.75));

  const e = await rpc('export.start', { output: path.join(T, 'e2e.mp4'), profile: 'h264-source' });
  const d = await rpc('export.wait', { job: e.jobId, timeoutMs: 200000 });
  console.log('export', d.status, d.bytes, '->', d.output, d.error || '');

  /* GET-style convenience routes */
  const tl = await new Promise((res, rej) => { http.get('http://127.0.0.1:52718/tool/timeline.summary', (r) => { let x = ''; r.on('data', (c) => { x += c; }); r.on('end', () => res(JSON.parse(x))); }).on('error', rej); });
  console.log('GET /tool/timeline.summary ->', tl.result.count, 'clips');

  /* TCP line JSON-RPC */
  const tcpOut = await new Promise((resolve) => {
    const s = net.connect(52717, '127.0.0.1', () => {
      s.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'rpc.hello' }) + '\n');
      s.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'clip.split', params: { clip: 'all', time: 2.5 } }) + '\n');
      s.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'history.undo' }) + '\n');
    });
    let buf = ''; const got = [];
    s.on('data', (dd) => { buf += dd; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); if (l.id) got.push(l); if (got.length >= 3) { s.end(); resolve(got); } } });
    s.on('error', () => resolve(got));
    setTimeout(() => resolve(got), 20000);
  });
  console.log('TCP hello ->', tcpOut[0] && tcpOut[0].result.app, tcpOut[0] && tcpOut[0].result.tools, 'tools');
  console.log('TCP split ->', tcpOut[1] && JSON.stringify(tcpOut[1].result).slice(0, 70));
  console.log('TCP undo  ->', tcpOut[2] && JSON.stringify(tcpOut[2].result));
  console.log('E2E', d.status === 'done' && b.failed === 0 ? 'PASS' : 'CHECK');
})().catch((e) => { console.error('E2E FAIL', e.message); process.exit(1); });
