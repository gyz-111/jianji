'use strict';
/* End-to-end regression for the rebuilt proxy pipeline:
   1. wipe cached proxies
   2. proxy.status must report pending/missing for the clip source (not in library)
   3. proxy.build must actually build it and wait for the final state
   4. the renderer must be able to hot-swap a live layer onto the fresh proxy
   5. export must still read the ORIGINAL source, not the proxy */
const http = require('http');
const fs = require('fs');
const path = require('path');

function get(p) {
  return new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port: 9333, path: p }, (r) => {
      let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}
function rpc(method, params, port = 52718) {
  return new Promise((res, rej) => {
    const d = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: params || {} });
    const r = http.request({ host: '127.0.0.1', port, path: '/rpc', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(d) }, timeout: 900000 },
      (x) => { let b = ''; x.on('data', (c) => { b += c; }); x.on('end', () => { try { const o = JSON.parse(b); o.error ? rej(new Error(o.error.message)) : res(o.result); } catch (e) { rej(e); } }); });
    r.on('error', rej); r.end(d);
  });
}

(async () => {
  const state0 = await rpc('state.get', {});
  const src = state0.tracks.flatMap((t) => t.clips).find((c) => c.kind === 'video').source;
  console.log('source:', src);
  console.log('exists:', fs.existsSync(src));

  console.log('\n--- 1. clear proxies ---');
  console.log(JSON.stringify(await rpc('proxy.clear', {})));

  console.log('\n--- 2. status with no cache ---');
  const s1 = await rpc('proxy.status', { file: src });
  console.log(JSON.stringify({ count: s1.count, ready: s1.ready, pending: s1.pending, row: s1.items[0] && { inLibrary: s1.items[0].inLibrary, needsProxy: s1.items[0].needsProxy, status: s1.items[0].status, ready: s1.items[0].ready, proxy: s1.items[0].proxy } }));

  console.log('\n--- 3. build (must wait for final state) ---');
  const t0 = Date.now();
  const b = await rpc('proxy.build', { file: src });
  console.log('elapsed', ((Date.now() - t0) / 1000).toFixed(1) + 's');
  console.log(JSON.stringify({ started: b.started, ok: b.ok, reused: b.reused, note: b.note, items: b.items }, null, 1));
  const built = b.items && b.items[0];
  if (!built || !built.ok) { console.log('BUILD FAILED — stop'); process.exit(1); }
  console.log('proxy size MB', (fs.statSync(built.proxy).size / 1048576).toFixed(1));

  console.log('\n--- 4. status now ready ---');
  const s2 = await rpc('proxy.status', { file: src });
  console.log(JSON.stringify({ ready: s2.ready, pending: s2.pending, proxy: s2.items[0].proxy }));

  console.log('\n--- 5. renderer hot-swap onto the fresh proxy ---');
  const list = await get('/json/list');
  const page = list.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const wait = {};
  const send = (m, p) => new Promise((r) => { const i = ++id; wait[i] = r; ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && wait[m.id]) { wait[m.id](m); delete wait[m.id]; } };
  await new Promise((r) => { ws.onopen = r; });
  await send('Page.enable');
  const ev = async (e) => {
    const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) return 'EXC ' + JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails.text);
    return r.result.result.value;
  };
  console.log(await ev(`(async()=>{
    await refresh();
    seek(4); await new Promise(r=>setTimeout(r,2500));
    const rows=[...els.values()].map(r=>({ready:r.node.readyState,w:r.node.videoWidth||0,cv:+(r.node.currentTime||0).toFixed(2),err:r.node.error?r.node.error.code:0,src:(r.srcUsed||'').split(/[\\\\/]/).pop()}));
    return JSON.stringify(rows);
  })()`));
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  const out = path.join('.cache', 'rebuild-preview.png');
  fs.writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
  console.log('shot', out, fs.statSync(out).size);
  ws.close();

  console.log('\n--- 6. export still uses the original ---');
  const outPath = path.join(process.env.TEMP, 'yg-decode-regression.mp4');
  const e = await rpc('export.start', { output: outPath, profile: 'h264-720p' });
  console.log('job', e.jobId);
  const d = await rpc('export.wait', { job: e.jobId, timeoutMs: 600000 });
  console.log('export', d.status, d.bytes, 'bytes', d.error || '');
  if (d.status === 'done') {
    const fp = require('child_process').execFileSync('vendor/ffmpeg/ffprobe.exe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,height', '-of', 'default=nw=1', outPath], { encoding: 'utf8' });
    console.log(fp.trim());
  }
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
