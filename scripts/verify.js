'use strict';
/* deep test: model + tools + all export profiles + TCP RPC over the wire */
const path = require('path'); const fs = require('fs'); const net = require('net');
const { Store } = require('../src/core/store');
const ff = require('../src/core/ffmpeg');
const { buildRegistry } = require('../src/core/tools');
const { RpcHub } = require('../src/main/rpc');
const { execFileSync } = require('child_process');

const call = async (reg, n, a) => { try { return { ok: true, r: await reg.invoke(n, a || {}) }; } catch (e) { return { ok: false, e: e.message }; } };

(async () => {
  const T = path.join(process.env.TEMP, 'ygcut-smoke');
  fs.mkdirSync(T, { recursive: true });
  const img = path.join(T, 'img.png');
  if (!fs.existsSync(img)) execFileSync(ff.locateBin().ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'smptebars=size=800x600:d=1', '-frames:v', '1', img]);

  const store = new Store();
  const reg = buildRegistry({ store, ff, engine: { transports: () => ({}) } });
  const v1 = path.join(T, 'v1.mp4'); const a1 = path.join(T, 'a1.mp3');

  const r = await call(reg, 'media.import', { files: [v1, a1, img] });
  console.log('import', r.ok, r.ok ? r.r.assets.map((a) => a.kind + ':' + a.duration) : r.e);

  await call(reg, 'settings.set', { width: 640, height: 360, fps: 30 });
  const c1 = await call(reg, 'clip.add', { source: v1, start: 0 });
  const c2 = await call(reg, 'clip.add', { source: v1, start: 2, in: 2 });
  const ci = await call(reg, 'clip.add', { source: img, kind: 'image', start: 3.2, duration: 1.6 });
  const ct = await call(reg, 'text.add', { content: 'HELLO YGCut', start: 3.4, duration: 2.6, fontSize: 60, color: '#ffd166', stroke: { width: 4, color: '#000000' } });
  const ca = await call(reg, 'clip.add', { source: a1, kind: 'audio', track: 1, start: 0, duration: 5 });
  console.log('clips', [c1, c2, ci, ct, ca].map((x) => x.ok ? x.r.id.slice(-4) : 'ERR:' + x.e).join(','));

  console.log('transition', (await call(reg, 'transition.add', { clip: c1.r.id, type: 'fade', duration: 0.6 })).ok);
  console.log('effect', (await call(reg, 'effect.apply', { clip: ci.r.id, type: 'vignette', params: {} })).ok);
  console.log('effect2', (await call(reg, 'effect.apply', { clip: c2.r.id, type: 'sepia', params: {} })).ok);
  console.log('update', (await call(reg, 'clip.update', { clip: ca.r.id, volume: 0.7, fade: { in: 0.5, out: 0.8 } })).ok);
  console.log('marker', (await call(reg, 'marker.add', { time: 4, label: 'hit' })).ok);
  console.log('subtitles', JSON.stringify((await call(reg, 'text.subtitles', { cues: [{ start: 0, end: 1.5, text: 'cue A' }, { start: 1.6, duration: 1, text: 'cue B' }] })).r));

  const st = await call(reg, 'state.get');
  console.log('state clips:', st.r.tracks.reduce((a, t) => a + t.clips.length, 0), 'dur', st.r.duration);

  const pf = await call(reg, 'export.frame', { t: 4.2 });
  console.log('frame@4.2:', pf.ok ? (pf.r.mode || pf.r.error) + ' b64len=' + (pf.r.dataUrl || '').length : pf.e);
  console.log('frame@1:', (await call(reg, 'export.frame', { t: 1 })).r.mode);

  const jobs = {};
  for (const [tag, prof, ext] of [['mp4', 'h264-source', 'mp4'], ['mp3', 'mp3', 'mp3'], ['gif', 'gif-preview', 'gif'], ['720', 'h264-720p', 'mp4']]) {
    jobs[tag] = await call(reg, 'export.start', { output: path.join(T, 'deep-' + tag + '.' + ext), profile: prof });
  }
  for (const [tag, j] of Object.entries(jobs)) {
    const d = await call(reg, 'export.wait', { job: j.r.jobId, timeoutMs: 240000 });
    console.log('export', tag, d.r.status, d.r.bytes, d.r.error || '', (d.r.tail || '').slice(0, 200));
  }

  /* ---- TCP RPC over the wire ---- */
  const hub = new RpcHub({ registry: reg, store, port: 52817, host: '127.0.0.1' });
  await hub.startTcp(52817);
  await new Promise((resolve) => {
    const s = net.connect(52817, '127.0.0.1', () => {
      s.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'rpc.hello' }) + '\n');
      s.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'timeline.summary' }) + '\n');
      s.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'clip.split', params: { clip: 'all', time: 4.6 } }) + '\n');
      s.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'batch.run', params: { calls: [{ name: 'marker.add', args: { time: 1, label: 'a' } }, { name: 'util.timecode', args: { t: 65.5 } }] } }) + '\n');
    });
    let buf = ''; const got = [];
    s.on('data', (d) => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const raw = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!raw.trim()) continue;
        let l; try { l = JSON.parse(raw); } catch (e) { continue; }
        if (l.id) got.push(l);
        if (got.length >= 4) { s.end(); fin(); }
      }
    });
    s.on('error', (e) => { console.log('sock err', e.message); resolve(); });
    const fin = () => {
      const g = (id) => got.find((x) => x.id === id);
      console.log('RPC hello:', g(1).result.app, 'tools', g(1).result.tools, 'dur', g(1).result.project.duration);
      console.log('RPC summary:', g(2).result.count, 'clips');
      console.log('RPC split-all:', JSON.stringify(g(3).result).slice(0, 110));
      console.log('RPC batch:', g(4).result.executed, 'failed', g(4).result.failed, '| tc=', g(4).result.results[1].result.tc);
      resolve();
    };
    setTimeout(() => { console.log('RPC got', got.length, 'of 4'); resolve(); }, 25000);
  }).finally(() => hub.closeAll());

  console.log('DEEP DONE');
})().catch((e) => { console.error('DEEP FAIL', e); process.exit(1); });
