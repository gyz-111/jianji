'use strict';
const http = require('http'); const fs = require('fs'); const path = require('path');
function get(p) { return new Promise((res, rej) => { http.get({ host: '127.0.0.1', port: 9333, path: p }, (r) => { let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => res(JSON.parse(b))); }).on('error', rej); }); }
(async () => {
  const list = await get('/json/list');
  const page = list.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const wait = {};
  const send = (m, p) => new Promise((r) => { const i = ++id; wait[i] = r; ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && wait[m.id]) { wait[m.id](m); delete wait[m.id]; } };
  await new Promise((r) => { ws.onopen = r; });
  const ev = async (e) => { const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }); return r.exceptionDetails ? 'EXC ' + JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails.text) : r.result.result.value; };
  await send('Page.enable');
  for (const [tag, t] of [['a', 1.0], ['b', 3.6], ['c', 4.3]]) {
    await ev(`(async()=>{ seek(${t}); await new Promise(r=>setTimeout(r,900)); return 'ok' })()`);
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    const out = path.join(__dirname, '..', '.cache', `gui-${tag}.png`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
    console.log(out, fs.statSync(out).size, await ev(`[...els.values()].map(r=>r.node.tagName+':'+r.node.style.opacity).join(',')`));
  }
  ws.close();
})();
