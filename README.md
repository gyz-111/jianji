# YGCut

YGCut 是一个 **AI 可控的桌面剪辑工作站**。它把整条时间线开放成 JSON-RPC 工具集，任何能发 TCP / HTTP 请求的模型或脚本都可以直接导入素材、切分片段、加字幕与转场、混音并导出成片；同时保留完整的可视化多轨时间线，人可以随时接手精修。

## 功能

- 多轨时间线：视频 / 音频 / 字幕轨，切割、变速、转场、特效、关键帧
- AI 助手面板：自然语言指令，或直接粘贴 JSON-RPC 调用
- 本地处理：素材探测、代理、波形、缩略图、渲染全部在本机完成
- 渲染导出：H.264 / H.265 / VP9 / ProRes / GIF / 音频，支持硬件编码
- 三种接入方式：TCP、HTTP(SSE)、stdio，`127.0.0.1` 回环，可选 token 校验
- 无云端依赖，项目数据保存在本机 `%APPDATA%\YGCut`

## 快速开始

需要 Node.js 与 Electron 运行时。

```bash
# 安装 Electron（如果本地还没有）
npm install --save-dev electron

# 启动
npm start

# 以 stdio 模式启动（供 harness 作为子进程驱动）
npm run stdio
```

FFmpeg 查找顺序：`YGCUT_FFMPEG_DIR` → `vendor/ffmpeg/` → 应用目录 → 系统 `PATH`。把 `ffmpeg.exe` / `ffprobe.exe` 放进 `vendor/ffmpeg/` 即可开箱使用。

## AI 控制

| 传输 | 地址 | 说明 |
| --- | --- | --- |
| TCP | `127.0.0.1:52717` | 换行分隔的 JSON-RPC 2.0 |
| HTTP | `http://127.0.0.1:52718` | `GET /tools`、`POST /rpc`、`GET /state`、`GET /events` |
| stdio | `npm run stdio` | harness 作为子进程驱动 |

```json
{"jsonrpc":"2.0","id":1,"method":"rpc.hello"}
{"jsonrpc":"2.0","id":2,"method":"state.get"}
{"jsonrpc":"2.0","id":3,"method":"clip.split","params":{"clip":"all","time":3.5}}
```

完整工具清单与调用示例见 [docs/AI-CONTROL.md](docs/AI-CONTROL.md)。

相关环境变量：

- `YGCUT_RPC_PORT`：RPC 起始端口
- `YGCUT_RPC_TOKEN`：启用 token 校验
- `YGCUT_FFMPEG_DIR`：指定外部 ffmpeg 目录
- `YGCUT_DATA`：覆盖数据目录
- `JIANYING_DIR`：可选，复用剪映自带的 ffmpeg

## 打包

```bash
# 1. 将 Electron win32-x64 运行时解压到 vendor/electron（需包含 electron.exe）
# 2. 将 ffmpeg.exe / ffprobe.exe 放到 vendor/ffmpeg/
npm run build
```

产物：

- `dist/YGCut-<version>/`：便携版目录
- `dist/YGCut-Setup-<version>.exe`：单文件安装包（本机装有 7-Zip 时自动生成）

`vendor/`、`dist/` 已在 `.gitignore` 中忽略，不需要提交。

## 目录结构

```
src/main/       Electron 主进程、RPC 服务、预加载
src/core/       项目模型、ffmpeg、代理、工具注册表
src/renderer/   界面：时间线、预览、素材库、检查器、AI 面板
docs/           AI 控制协议文档
site/           产品落地页
scripts/        打包与开发辅助脚本
```

## License

MIT
