'use strict';
/* Verify the preview now renders real frames at several times, and that export still uses the original. */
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
function rpc(method, params) {
  return new Promise((res, rej) => {
    const d = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: params || {} });
    const r = http.request({ host: '127.0.0.1', port: 52718, path: '/rpc', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(d) }, timeout: 600000 },
      (x) => { let b = ''; x.on('data', (c) => { b += c; }); x.on('end', () => { try { const o = JSON.parse(b); o.error ? rej(new Error(o.error.message)) : res(o.result); } catch (e) { rej(e); } }); });
    r.on('error', rej); r.end(d);
  });
}

(async () => {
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

  for (const t of [1, 5, 11]) {
    const st = await ev(`(async()=>{
      seek(${t}); await new Promise(r=>setTimeout(r,2000));
      const rows=[...els.values()].map(r=>({ready:r.node.readyState,w:r.node.videoWidth||0,h:r.node.videoHeight||0,cv:+(r.node.currentTime||0).toFixed(2),err:r.node.error?r.node.error.code:0,src:(r.srcUsed||'').split(/[\\\\/]/).pop()}));
      return JSON.stringify({playhead:+S.playhead.toFixed(2),rows});
    })()`);
    console.log('t=' + t, st);
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    const out = path.join('.cache', `verify-${t}.png`);
    fs.writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
    console.log('   ', out, fs.statSync(out).size);
  }

  console.log('== proxy.status ==');
  console.log(JSON.stringify(await rpc('proxy.status', {}), null, 1).slice(0, 1200));

  console.log('== previewSource vs source (export still original) ==');
  const s = await rpc('state.get', {});
  for (const tr of s.tracks) for (const c of tr.clips) {
    if (c.kind !== 'video') continue;
    console.log('  source   :', c.source);
    console.log('  preview  :', c.previewSource);
    console.log('  differs  :', c.previewSource !== c.source, '| needsProxy', c.needsProxy);
  }
  ws.close();
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
