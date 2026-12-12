'use strict';
/* Final gate: continuous playback, library-import path, and idle CPU sanity. */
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

  console.log('--- 1. continuous playback from 1s for 4s ---');
  console.log(await ev(`(async()=>{
    seek(1); await new Promise(r=>setTimeout(r,800));
    S.playing=true; window.yg.setPlaying(true);
    const samples=[];
    for (let i=0;i<8;i+=1){ await new Promise(r=>setTimeout(r,500));
      const rec=[...els.values()].find(x=>x.node.tagName==='VIDEO');
      samples.push(rec?{ph:+S.playhead.toFixed(2),cv:+(rec.node.currentTime||0).toFixed(2),ready:rec.node.readyState,err:rec.node.error?rec.node.error.code:0,paused:rec.node.paused}:null); }
    S.playing=false; window.yg.setPlaying(false);
    return JSON.stringify(samples);
  })()`));

  console.log('\n--- 2. scrub hard: jump across the clip ---');
  console.log(await ev(`(async()=>{
    const out=[];
    for (const t of [0.2,9.5,13.2,0.1,7]) {
      seek(t); await new Promise(r=>setTimeout(r,700));
      const rec=[...els.values()].find(x=>x.node.tagName==='VIDEO');
      out.push(rec?{t,ph:+S.playhead.toFixed(2),cv:+(rec.node.currentTime||0).toFixed(2),ready:rec.node.readyState,err:rec.node.error?rec.node.error.code:0}:{t,missing:true});
    }
    return JSON.stringify(out);
  })()`));

  console.log('\n--- 3. library import path (asset map + auto proxy) ---');
  const src = (await rpc('state.get', {})).tracks.flatMap((t) => t.clips).find((c) => c.kind === 'video').source;
  await rpc('proxy.clear', {});
  const imp = await rpc('media.import', { files: [src] });
  console.log('imported', imp.imported, '| assets', imp.assets.map((a) => ({ name: a.name.slice(0, 10), codec: a.videoCodec, need: a.needsProxy, st: a.proxyStatus })));
  let ready = null;
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    const st = await rpc('proxy.status', { file: src });
    const row = st.items[0];
    if (row && row.ready) { ready = row; break; }
    if (row && row.status === 'failed') { console.log('FAILED', row.error); break; }
  }
  console.log('auto-built:', ready ? { ready: ready.ready, proxy: path.basename(ready.proxy), inLibrary: ready.inLibrary } : 'NOT READY');

  console.log('\n--- 4. preview still renders after library import ---');
  console.log(await ev(`(async()=>{ await refresh(); seek(6); await new Promise(r=>setTimeout(r,1800));
    const rec=[...els.values()].find(x=>x.node.tagName==='VIDEO');
    return JSON.stringify(rec?{ready:rec.node.readyState,w:rec.node.videoWidth,cv:+(rec.node.currentTime||0).toFixed(2),err:rec.node.error?rec.node.error.code:0,src:(rec.srcUsed||'').split(/[\\\\/]/).pop()}:null); })()`));
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join('.cache', 'final-state.png'), Buffer.from(shot.result.data, 'base64'));
  console.log('shot .cache/final-state.png');

  console.log('\n--- 5. listProxies ---');
  console.log(await ev(`(async()=>{ const r=await window.yg.aiInvoke('proxy.build',{file:S.state.tracks[0].clips[0].source,wait:false}); return JSON.stringify(r.result); })()`));
  ws.close();
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
