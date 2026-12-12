'use strict';
/* Validate the proxy pipeline end to end against the real 4K HEVC file. */
const http = require('http'); const path = require('path'); const fs = require('fs');
const FILE = process.argv[2];
function rpc(method, params) {
  return new Promise((res, rej) => {
    const d = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: params || {} });
    const r = http.request({ host: '127.0.0.1', port: 52718, path: '/rpc', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(d) }, timeout: 600000 },
      (x) => { let b = ''; x.on('data', (c) => { b += c; }); x.on('end', () => { try { const o = JSON.parse(b); o.error ? rej(new Error(o.error.message)) : res(o.result); } catch (e) { rej(e); } }); });
    r.on('error', rej); r.end(d);
  });
}
function get(p) { return new Promise((res, rej) => { http.get({ host: '127.0.0.1', port: 9333, path: p }, (r) => { let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => res(JSON.parse(b))); }).on('error', rej); }); }

(async () => {
  await rpc('project.new', { name: 'HEVC proxy test', fps: 30, resolution: '1920x1080' });

  console.log('--- playable? ---');
  await rpc('media.import', { files: [FILE] });
  const pl = await rpc('media.playable', { file: FILE });
  console.log('codec', pl.codec, pl.width + 'x' + pl.height, '=>', pl.recommendation, '|', pl.reasons.join('; '));

  console.log('--- thumbnails timing ---');
  const t0 = Date.now();
  const th = await rpc('media.thumbnails', { file: FILE, count: 16 });
  console.log('  ', th.count, 'frames in', Date.now() - t0, 'ms');

  console.log('--- proxy status right after import ---');
  let st = await rpc('proxy.status', {});
  console.log('  ', JSON.stringify(st.items.map((i) => ({ n: i.name.slice(0, 12), need: i.needsProxy, s: i.status, p: i.progress }))));

  console.log('--- wait for proxy ---');
  const t1 = Date.now();
  let ready = null;
  for (let i = 0; i < 300; i += 1) {
    st = await rpc('proxy.status', {});
    const row = st.items[0];
    if (row.ready) { ready = row; break; }
    if (row.status === 'failed') { console.log('  FAILED:', row.error); break; }
    if (i % 4 === 0) console.log('  ', Math.round((row.progress || 0) * 100) + '%', row.status);
    await new Promise((r) => setTimeout(r, 500));
  }
  console.log('  proxy ready in', ((Date.now() - t1) / 1000).toFixed(1) + 's', ready ? ready.proxy : 'NOT READY');
  if (ready) console.log('  proxy size', (fs.statSync(ready.proxy).size / 1048576).toFixed(1), 'MB');

  console.log('--- clip + preview source ---');
  const c = await rpc('clip.add', { source: FILE, start: 0 });
  const state = await rpc('state.get');
  const cl = state.tracks.flatMap((t) => t.clips).find((x) => x.id === c.id);
  console.log('  original :', path.basename(cl.source));
  console.log('  preview  :', cl.previewSource ? path.basename(cl.previewSource) : '(none)');
  console.log('  using proxy:', cl.previewSource && cl.previewSource !== cl.source);

  console.log('--- export still uses the original ---');
  const e = await rpc('export.start', { output: path.join(process.env.TEMP, 'proxy-test-out.mp4'), profile: 'h264-source' });
  const d = await rpc('export.wait', { job: e.jobId, timeoutMs: 300000 });
  console.log('  export', d.status, d.bytes, 'bytes', d.error || '', (d.tail || '').slice(0, 200));

  console.log('--- live preview layer state ---');
  const list = await get('/json/list');
  const page = list.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const wait = {};
  const send = (m, p) => new Promise((r) => { const i = ++id; wait[i] = r; ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && wait[m.id]) { wait[m.id](m); delete wait[m.id]; } };
  await new Promise((r) => { ws.onopen = r; });
  await send('Page.enable');
  const ev = async (e) => { const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }); return r.exceptionDetails ? 'EXC ' + JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails.text) : r.result.result.value; };
  for (const t of [5, 40]) {
    console.log('  t=' + t, await ev(`(async()=>{
      seek(${t}); await new Promise(r=>setTimeout(r,1800));
      return JSON.stringify([...els.values()].map(r=>({k:r.clip.kind,ready:r.node.readyState,err:r.node.error?r.node.error.code:0,w:r.node.videoWidth||0,cv:+(r.node.currentTime||0).toFixed(1),show:r.node.style.display!=='none',src:(r.srcUsed||'').split(/[\\\\/]/).pop()})));
    })()`));
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    const out = path.join(__dirname, '..', '.cache', `proxy-${t}.png`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
    console.log('   shot', out, fs.statSync(out).size);
  }
  ws.close();
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
