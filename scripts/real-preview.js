'use strict';
/* Fresh project + real file, then screenshot the preview at several times. */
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
function get(p) { return new Promise((res, rej) => { http.get({ host: '127.0.0.1', port: 9333, path: p }, (r) => { let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => res(JSON.parse(b))); }).on('error', rej); }); }

(async () => {
  await rpc('project.new', { name: 'Real 4K HEVC', fps: 30, resolution: '1920x1080' });
  await rpc('media.import', { files: [FILE] });
  const c = await rpc('clip.add', { source: FILE, start: 0 });
  console.log('clip', JSON.stringify(c));
  const st = await rpc('state.get');
  const cl = st.tracks.flatMap((t) => t.clips).find((x) => x.id === c.id);
  console.log('clip fields:', JSON.stringify({ source: cl.source, dur: cl.duration, sw: cl.sourceWidth, sh: cl.sourceHeight, sdur: cl.sourceDuration }));

  const list = await get('/json/list');
  const page = list.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const wait = {};
  const send = (m, p) => new Promise((r) => { const i = ++id; wait[i] = r; ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && wait[m.id]) { wait[m.id](m); delete wait[m.id]; } };
  await new Promise((r) => { ws.onopen = r; });
  await send('Page.enable');
  const ev = async (e) => { const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }); return r.exceptionDetails ? 'EXC ' + JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails.text) : r.result.result.value; };

  for (const t of [2, 30]) {
    console.log('t=' + t, await ev(`(async()=>{
      seek(${t}); await new Promise(r=>setTimeout(r,2500));
      const rows=[...els.values()].map(r=>({
        tag:r.node.tagName, kind:r.clip.kind, op:r.node.style.opacity,
        w:r.node.videoWidth||0, h:r.node.videoHeight||0, ready:r.node.readyState,
        err:r.node.error?r.node.error.code:0, cv:(r.node.currentTime||0).toFixed(2),
        cssW:r.node.style.width, cssH:r.node.style.height, disp:r.node.style.display,
        src:(r.node.currentSrc||'').slice(-40)
      }));
      return JSON.stringify({playhead:S.playhead,layers:rows,stage:document.getElementById('stage').getBoundingClientRect().width+'x'+document.getElementById('stage').getBoundingClientRect().height});
    })()`));
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    const out = path.join(__dirname, '..', '.cache', `real-${t}.png`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
    console.log('  ->', out, fs.statSync(out).size);
  }
  ws.close();
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
