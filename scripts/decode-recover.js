'use strict';
/* Focused: after a proxy file is deleted and rebuilt at the same path, does a live
   layer that already pointed at that path recover? */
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

  const probe = `(()=>{const rows=[...els.values()].map(r=>({ready:r.node.readyState,w:r.node.videoWidth||0,cv:+(r.node.currentTime||0).toFixed(2),err:r.node.error?r.node.error.code:0,msg:r.node.error?String(r.node.error.message||'').slice(0,70):'',paused:r.node.paused,src:(r.srcUsed||'').split(/[\\\\/]/).pop()}));return JSON.stringify({play:S.playing,playhead:+S.playhead.toFixed(2),rows});})()`;

  console.log('A. current :', await ev(probe));

  console.log('\nB. pause + hard reload every layer:');
  console.log(await ev(`(async()=>{
    S.playing=false;
    for (const [,r] of els){ if(r.node.tagName!=='VIDEO') continue; try{r.node.pause();}catch(e){}
      const u=r.node.currentSrc||r.node.src; r.node.removeAttribute('src'); r.node.load();
      await new Promise(z=>setTimeout(z,120));
      r.node.src=u; r.node.load(); }
    await new Promise(z=>setTimeout(z,1800));
    const rows=[...els.values()].map(r=>({ready:r.node.readyState,w:r.node.videoWidth||0,cv:+(r.node.currentTime||0).toFixed(2),err:r.node.error?r.node.error.code:0,msg:r.node.error?String(r.node.error.message||'').slice(0,70):''}));
    return JSON.stringify(rows);
  })()`));

  console.log('\nC. seek to 4 with playback paused:');
  console.log(await ev(`(async()=>{ seek(4); await new Promise(r=>setTimeout(r,1500)); return ${probe}; })()`));
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join('.cache', 'recover.png'), Buffer.from(shot.result.data, 'base64'));
  console.log('shot .cache/recover.png');

  console.log('\nD. does a brand-new <video> accept the same file?');
  const src = (await rpc('state.get', {})).tracks.flatMap((t) => t.clips).find((c) => c.kind === 'video').previewSource;
  console.log('   src:', src);
  console.log('   ', await ev(`(async()=>{
    const v=document.createElement('video'); v.muted=true; v.preload='auto';
    const done=new Promise(res=>{
      v.addEventListener('canplay',()=>res('CANPLAY'));
      v.addEventListener('error',()=>res('ERR '+(v.error&&v.error.code)+' '+(v.error&&v.error.message)));
      setTimeout(()=>res('TIMEOUT ready='+v.readyState+' err='+(v.error?v.error.code:'-')),7000);
    });
    v.src='file:///'+${JSON.stringify(String(src).replace(/\\/g, '/'))};
    v.load();
    const r=await done; v.src=''; v.load(); return r;
  })()`));
  ws.close();
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
