'use strict';
/* headless smoke test: model + tools + export through the registry */
const path = require('path');
const fs = require('fs');
const { Store } = require('../src/core/store');
const ff = require('../src/core/ffmpeg');
const { buildRegistry } = require('../src/core/tools');
const { execFileSync } = require('child_process');

(async () => {
  const store = new Store();
  const engine = { transports: () => ({ test: true }) };
  const reg = buildRegistry({ store, ff, engine });
  console.log('tools:', reg.count());

  const tmp = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'ygcut-smoke');
  fs.mkdirSync(tmp, { recursive: true });
  const v1 = path.join(tmp, 'v1.mp4');       // with audio
  const vSilent = path.join(tmp, 'vsilent.mp4'); // video only
  const a1 = path.join(tmp, 'a1.mp3');
  const b = ff.locateBin();
  execFileSync(b.ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=4', '-f', 'lavfi', '-i', 'sine=f=440:d=4', '-shortest', '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac', v1]);
  execFileSync(b.ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=2', '-c:v', 'libx264', '-preset', 'veryfast', vSilent]);
  execFileSync(b.ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=f=220:d=6', '-c:a', 'libmp3lame', a1]);
  console.log('fixtures ok:', fs.existsSync(v1), fs.existsSync(vSilent), fs.existsSync(a1));

  const imported = await reg.invoke('media.import', { files: [v1, vSilent, a1] });
  console.log('import', imported.imported, 'errors', imported.errors.length);

  const clip = await reg.invoke('clip.add', { source: v1, track: 0, start: 0 });
  console.log('clip.add', clip.id, clip.duration);
  const split = await reg.invoke('clip.split', { clip: clip.id, time: 2 });
  console.log('split', JSON.stringify(split));

  await reg.invoke('clip.add', { source: a1, track: 1 });
  await reg.invoke('effect.apply', { clip: 'all', type: 'brightness', params: { amount: 0.1 } });
  const sum = await reg.invoke('timeline.summary', {});
  console.log('summary clips:', sum.count, 'dur:', sum.duration);

  console.log('settings', JSON.stringify(await reg.invoke('settings.set', { width: 640, height: 360 })));
  const frame = await reg.invoke('export.frame', { t: 1 });
  console.log('preview frame bytes:', frame.dataUrl ? frame.dataUrl.length : frame);

  // regression: a source with no audio stream must still export
  await reg.invoke('clip.add', { source: vSilent, track: 0, start: 10 });
  const ex = await reg.invoke('export.start', { output: path.join(tmp, 'out-silent.mp4'), profile: 'h264-source' });
  const done = await reg.invoke('export.wait', { job: ex.jobId, timeoutMs: 180000 });
  console.log('silent export', done.status, done.bytes || 0, done.error || '');

  const saved = await reg.invoke('project.save', { file: path.join(tmp, 'p.ygcut.json') });
  console.log('save', JSON.stringify(saved), 'assets in file:', JSON.parse(fs.readFileSync(saved.path, 'utf8')).assets.length);

  console.log('SMOKE', done.status === 'done' ? 'PASS' : 'FAIL');
  if (done.status !== 'done') process.exit(1);
})().catch((e) => { console.error('SMOKE FAIL', e && e.message ? e.message : e); process.exit(1); });
