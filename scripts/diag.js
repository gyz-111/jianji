'use strict';
const http = require('http');
function get(p) { return new Promise((res, rej) => { http.get({ host: '127.0.0.1', port: 9333, path: p }, (r) => { let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => res(JSON.parse(b))); }).on('error', rej); }); }
(async () => {
  const list = await get('/json/list');
  const page = list.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const wait = {};
  const send = (method, params) => new Promise((r) => { const i = ++id; wait[i] = r; ws.send(JSON.stringify({ id: i, method, params: params || {} })); });
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && wait[m.id]) { wait[m.id](m); delete wait[m.id]; } };
  await new Promise((r) => { ws.onopen = r; });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) return 'EXC: ' + JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails.text);
    return r.result.result.value;
  };
  console.log('layers html:', await ev(`document.getElementById('layers').innerHTML.slice(0,400)`));
  console.log('S.playhead:', await ev(`S.playhead`));
  console.log('stage rect:', await ev(`JSON.stringify(document.getElementById('stage').getBoundingClientRect())`));
  console.log('empty display:', await ev(`getComputedStyle(document.getElementById('stageEmpty')).display`));
  console.log('els size:', await ev(`els.size`));
  console.log('video states:', await ev(`[...els.values()].map(r=>r.node.tagName+' op='+r.node.style.opacity+' w='+r.node.style.width+' ready='+r.node.readyState+' cv='+(r.node.currentTime||0)+' vs='+r.node.videoWidth+' err='+(r.node.error?r.node.error.code:'-')).join(' || ')`));
  console.log('clipsUnder@0:', await ev(`JSON.stringify(clipsUnder(S.state,0).map(x=>x.c.kind+':'+x.c.name))`));
  console.log('masterVol:', await ev(`document.getElementById('masterVol').value`));
  await ev(`(async()=>{ seek(1.0); await new Promise(r=>setTimeout(r,600)); return [...els.values()].map(r=>r.node.tagName+' op='+r.node.style.opacity+' cv='+(r.node.currentTime||0)+' ready='+r.node.readyState).join(' | ')})()`);
  console.log('after seek:', await ev(`(async()=>{ seek(1.0); await new Promise(r=>setTimeout(r,800)); return [...els.values()].map(r=>r.node.tagName+' op='+r.node.style.opacity+' cv='+(r.node.currentTime||0).toFixed(2)+' ready='+r.node.readyState+' w='+r.node.videoWidth).join(' | ')})()`));
  ws.close();
})();
