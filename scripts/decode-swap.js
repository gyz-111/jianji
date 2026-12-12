'use strict';
/* Live check: does the existing on-disk proxy make the broken layer render? */
const http = require('http');
function get(p) {
  return new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port: 9333, path: p }, (r) => {
      let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}
const PROXY = process.argv[2];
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

  console.log('proxy.build via app tool (file not in asset map):');
  console.log('  ', await ev(`(async()=>{ const r = await window.yg.aiInvoke('proxy.build',{file:S.state.tracks[0].clips[0].source}); return JSON.stringify(r); })()`));
  console.log('proxy.status:');
  console.log('  ', await ev(`(async()=>{ const r = await window.yg.aiInvoke('proxy.status',{}); return JSON.stringify(r); })()`));

  console.log('force-swap layer to the on-disk proxy:');
  console.log('  ', await ev(`(async()=>{
    const rec=[...els.values()][0]; if(!rec) return 'no layer';
    rec.node.src='file:///'+${JSON.stringify(String(PROXY).replace(/\\/g, '/'))};
    rec.node.load();
    await new Promise(r=>setTimeout(r,2500));
    try{ rec.node.currentTime=6; }catch(e){}
    await new Promise(r=>setTimeout(r,1500));
    return JSON.stringify({ready:rec.node.readyState,w:rec.node.videoWidth,h:rec.node.videoHeight,cv:+(rec.node.currentTime||0).toFixed(2),err:rec.node.error?rec.node.error.code:0});
  })()`));
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  const fs = require('fs'); const path = require('path');
  const out = path.join('.cache', 'decode-after-swap.png');
  fs.writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
  console.log('shot', out, fs.statSync(out).size);
  ws.close();
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
