'use strict';
/**
 * YGCut packager — no electron-builder, no new downloads.
 * Reuses the Electron runtime already extracted at vendor/electron,
 * renames the host exe to YGCut.exe, ships the app at resources/app,
 * bundles ffmpeg/ffprobe, then (optionally) wraps it into one SFX exe
 * using a locally installed 7-Zip (optional).
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const VENDOR = path.join(ROOT, 'vendor');
const DIST = path.join(ROOT, 'dist');
const NAME = 'YGCut';
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const OUT = path.join(DIST, `${NAME}-${VERSION}`);
const ARCH = 'win32-x64';

/** real tool count straight from the registry, so the README never drifts */
function toolCount() {
  try {
    const ffmod = require(path.join(ROOT, 'src', 'core', 'ffmpeg'));
    const { buildRegistry } = require(path.join(ROOT, 'src', 'core', 'tools'));
    return buildRegistry({ store: {}, ff: ffmod, engine: { transports: () => ({}) } }).count();
  } catch (e) { return 0; }
}

function log(...a) { console.log('[build]', ...a); }
function rm(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* ignore */ } }
function cp(src, dst, filter) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const e of fs.readdirSync(src)) {
      if (filter && !filter(e)) continue;
      cp(path.join(src, e), path.join(dst, e));
    }
  } else fs.copyFileSync(src, dst);
}
function copyFile(src, dst) { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); }
function which(cands) {
  for (const c of cands) {
    if (!c) continue;
    if (fs.existsSync(c)) return path.resolve(c);
    try {
      const hit = execFileSync('where', [c], { encoding: 'utf8' }).trim().split(/\r?\n/)[0];
      if (hit && fs.existsSync(hit)) return hit;
    } catch (e) { /* not on PATH */ }
  }
  return null;
}

function main() {
  const elDir = path.join(VENDOR, 'electron');
  const elExe = path.join(elDir, 'electron.exe');
  if (!fs.existsSync(elExe)) throw new Error(`缺少 Electron 运行时: ${elExe}（请将 Electron 解压到 vendor/electron）`);

  log('清理输出目录');
  rm(OUT); fs.mkdirSync(OUT, { recursive: true });

  /* 1. Electron runtime -> YGCut.exe */
  log('复制 Electron 运行时');
  const skip = new Set(['electron.exe', 'default_app.asar', 'LICENSE', 'LICENSES.chromium.html', 'version']);
  for (const e of fs.readdirSync(elDir)) {
    if (skip.has(e)) continue;
    cp(path.join(elDir, e), path.join(OUT, e));
  }
  copyFile(elExe, path.join(OUT, `${NAME}.exe`));
  const verFile = path.join(elDir, 'version');
  if (fs.existsSync(verFile)) fs.writeFileSync(path.join(OUT, 'version'), fs.readFileSync(verFile));

  /* 2. app payload at resources/app */
  log('打包应用源码 -> resources/app');
  const appDir = path.join(OUT, 'resources', 'app');
  fs.mkdirSync(appDir, { recursive: true });
  for (const d of ['src', 'docs', 'scripts', 'build']) {
    const p = path.join(ROOT, d);
    if (fs.existsSync(p)) cp(p, path.join(appDir, d));
  }
  copyFile(path.join(ROOT, 'package.json'), path.join(appDir, 'package.json'));
  // strip dev-only test fixtures from the shipped copy
  rm(path.join(appDir, 'scripts', '_dbg.js'));
  rm(path.join(appDir, 'scripts', '_frames.js'));

  /* 3. ffmpeg sidecar */
  log('打包 ffmpeg/ffprobe');
  const ffDir = path.join(VENDOR, 'ffmpeg');
  const target = path.join(appDir, 'vendor', 'ffmpeg');
  for (const f of ['ffmpeg.exe', 'ffprobe.exe']) {
    const p = path.join(ffDir, f);
    if (fs.existsSync(p)) copyFile(p, path.join(target, f));
    else log('警告: 缺少', f);
  }

  /* 4. branding + metadata */
  const icon = path.join(ROOT, 'build', 'icon.ico');
  if (fs.existsSync(icon)) copyFile(icon, path.join(appDir, 'build', 'icon.ico'));

  const pkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
  pkg.name = NAME.toLowerCase();
  pkg.productName = NAME;
  pkg.version = VERSION;
  fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify(pkg, null, 2));

  /* 5. optional: patch exe icon + version info with rcedit if already present */
  const rcedit = which([
    path.join(ROOT, '.cache', 'rcedit', 'rcedit-x64.exe'),
    path.join(ROOT, 'node_modules', 'rcedit', 'bin', 'rcedit-x64.exe'),
  ]);
  if (rcedit && fs.existsSync(icon)) {
    log('rcedit 注入图标/版本信息');
    try {
      execFileSync(rcedit, [path.join(OUT, `${NAME}.exe`), '--set-icon', icon,
        '--set-version-string', 'ProductName', NAME,
        '--set-version-string', 'FileDescription', 'YGCut — AI-controllable video editor',
        '--set-version-string', 'CompanyName', 'YG',
        '--set-version-string', 'LegalCopyright', `© ${new Date().getFullYear()} YG`,
        '--set-file-version', VERSION, '--set-product-version', VERSION], { stdio: 'inherit' });
    } catch (e) { log('rcedit 失败（不影响运行）:', e.message); }
  } else {
    log('未找到 rcedit，跳过 exe 图标注入（窗口/任务栏图标仍生效）');
  }

  /* 6. launcher + readme next to the exe */
  fs.writeFileSync(path.join(OUT, 'README-使用说明.txt'), readme(), 'utf8');
  fs.writeFileSync(path.join(OUT, 'run-ai-demo.cmd'), [
    '@echo off',
    'setlocal',
    'title YGCut AI demo',
    'set "DOC=%~dp0resources\\app\\docs\\AI-CONTROL.md"',
    'if exist "%DOC%" (start "" notepad "%DOC%") else (echo 启动 YGCut 后访问 http://127.0.0.1:52718/tools 查看工具列表)',
    'echo.',
    'echo 示例 TCP 调用: {"jsonrpc":"2.0","id":1,"method":"rpc.tools"}',
    'pause',
    '',
  ].join('\r\n'), 'utf8');

  /* 7. sizes */
  const bytes = dirSize(OUT);
  log(`便携版完成: ${OUT}  (${(bytes / 1048576).toFixed(1)} MB)`);

  /* 8. optional single-file SFX via the installed 7-Zip */
  const seven = which(['C:\\Program Files\\7-Zip\\7z.exe', 'C:\\Program Files (x86)\\7-Zip\\7z.exe', '7z.exe']);
  const sfxBase = which(['C:\\Program Files\\7-Zip\\7z.sfx', 'C:\\Program Files (x86)\\7-Zip\\7z.sfx', '7z.sfx']);
  if (seven && sfxBase) {
    const a7z = path.join(DIST, `${NAME}-Setup-${VERSION}.7z`);
    const setup = path.join(DIST, `${NAME}-Setup-${VERSION}.exe`);
    log('压缩便携版 -> 7z');
    execFileSync(seven, ['a', '-t7z', '-mx=6', '-mmt=on', a7z, path.basename(OUT) + '\\*'], { cwd: DIST, stdio: 'inherit' });
    log('生成单文件安装包');
    const cfg = path.join(DIST, 'sfx-config.txt');
    fs.writeFileSync(cfg, ';!@Install@!UTF-8!\r\nTitle="YGCut"\r\nBeginPrompt="解压并运行 YGCut 剪辑工作站？"\r\nRunProgram="' + path.basename(OUT) + '\\' + NAME + '.exe"\r\n;!@InstallEnd@!\r\n', 'ascii');
    const out = fs.openSync(setup, 'w');
    const parts = [fs.readFileSync(sfxBase), fs.readFileSync(cfg), fs.readFileSync(a7z)];
    for (const p of parts) fs.writeSync(out, p);
    fs.closeSync(out);
    rm(a7z); rm(cfg);
    log(`安装包: ${setup} (${(fs.statSync(setup).size / 1048576).toFixed(1)} MB)`);
  } else log('未找到 7-Zip，跳过单文件安装包');

  log('全部完成');
}

function dirSize(p) {
  let s = 0;
  for (const e of fs.readdirSync(p, { withFileTypes: true })) {
    const f = path.join(p, e.name);
    s += e.isDirectory() ? dirSize(f) : fs.statSync(f).size;
  }
  return s;
}

function readme() {
  return [
    `${NAME} ${VERSION} — AI 可控剪辑工作站`,
    '',
    '运行：双击 YGCut.exe（便携版，免安装）。',
    '',
    'AI 控制端口（本机回环）：',
    '  TCP   127.0.0.1:52717   换行分隔的 JSON-RPC 2.0',
    '  HTTP  http://127.0.0.1:52718   GET /tools · POST /rpc · GET /state · GET /events(SSE)',
    '  stdio YGCut.exe --stdio  由 harness 作为子进程驱动',
    '',
    '常用调用：',
    '  {"jsonrpc":"2.0","id":1,"method":"rpc.hello"}',
    '  {"jsonrpc":"2.0","id":2,"method":"state.get"}',
    '  {"jsonrpc":"2.0","id":3,"method":"media.import","params":{"files":["C:\\\\path\\\\a.mp4"]}}',
    '  {"jsonrpc":"2.0","id":4,"method":"clip.split","params":{"clip":"all","time":3.5}}',
    '  {"jsonrpc":"2.0","id":5,"method":"export.start","params":{"profile":"h264-720p","output":"C:\\\\path\\\\out.mp4"}}',
    '',
    '完整工具清单（' + toolCount() + ' 个）见 docs/AI-CONTROL.md，或调用 tool.list。',
    'DeepSeek harness 接入：见 docs/AI-CONTROL.md 第 5 节。',
    '',
    '快捷键：空格 播放/暂停 · Ctrl+K 播放头分割 · Delete 删除选中 · Ctrl+Z/Y 撤销重做 · M 加标记',
    '',
    '数据目录：%APPDATA%\\YGCut（项目、session.json）；可用 YGCUT_DATA 改路径。',
    '环境变量：YGCUT_RPC_PORT 改端口，YGCUT_RPC_TOKEN 加令牌校验，YGCUT_FFMPEG_DIR 指定外部 ffmpeg。',
  ].join('\r\n');
}

main();
