# YGCut AI 控制协议

YGCut 把整条时间线开放为一个 JSON-RPC 2.0 工具集，任何能发 TCP / HTTP 的模型或脚本都可以直接控制它。

## 1. 连接方式

| 传输 | 端点 | 说明 |
| --- | --- | --- |
| TCP | `127.0.0.1:52717` | 换行分隔的 JSON-RPC 2.0，最常用 |
| HTTP | `http://127.0.0.1:52718` | `GET /tools`、`POST /rpc`、`GET /state`、`GET /events`(SSE) |
| stdio | `YGCut.exe --stdio` | 由 harness 作为子进程驱动 |

- 端口被占用时会自动向后扫描（默认 +1 .. +23）。
- 设置环境变量 `YGCUT_RPC_TOKEN` 后，请求需带 `token`（HTTP 用 `x-ygcut-token` 头）。
- 所有时间单位都是**秒**，片段 id 来自 `state.get`。

## 2. 最小调用

TCP：

```json
{"jsonrpc":"2.0","id":1,"method":"rpc.hello"}
{"jsonrpc":"2.0","id":2,"method":"state.get"}
{"jsonrpc":"2.0","id":3,"method":"clip.split","params":{"clip":"all","time":3.5}}
```

HTTP：

```bash
curl http://127.0.0.1:52718/tools
curl -X POST http://127.0.0.1:52718/rpc -H "content-type: application/json" \
  -d "{\"method\":\"export.start\",\"params\":{\"profile\":\"h264-720p\",\"output\":\"C:\\\\path\\\\out.mp4\"}}"
```

## 3. 推荐代理流程

1. `project.info` / `state.get` —— 先观察时间线与素材。
2. `media.import` —— 导入素材（`files` 或 `directory`）。
3. `clip.add` / `clip.split` / `edit.removeSilence` —— 粗剪。
4. `effect.apply` / `transition.add` / `text.subtitles` —— 精修。
5. `export.start` → `export.wait` —— 渲染并等待完成。

## 4. 工具分组

- 状态：`state.get`、`project.info`、`timeline.summary`、`tool.list`、`tool.manifest`
- 素材：`media.import`、`media.list`、`media.probe`、`media.thumbnails`、`media.waveform`、`media.playable`
- 轨道 / 片段：`track.*`、`clip.add|update|remove|split|move|trim|find|at`
- 画面：`effect.*`、`transition.*`
- 音频：`audio.volume|mute|fade|normalize|loudness`
- 文字：`text.add|subtitles|fromSrt`
- 编辑：`edit.cutRange|removeSilence|autoCutBeats|shuffleClips|speedRamp|durationFit|stabilize|noiseReduce`
- 标记 / 播放：`marker.*`、`transport.seek|play`（`play` 支持 `rate` 倍速）
- 视图：`view.set`（zoom / select / scrollTo）
- 历史 / 设置：`history.*`、`settings.*`
- 项目：`project.new|save|load|exportJson`
- 导出：`export.start|status|wait|list|cancel|frame|previewNow|gif`（`gif` 支持 `from`/`to`）
- 代理：`proxy.status|build|clear`
- 组合：`batch.run`、`preset.verticalShorts|intro|outro`、`util.timecode|llm|fs`

完整参数以 `tool.list` / `GET /tools` 的实时输出为准。

## 5. 接入 DeepSeek

1. 在「AI 助手」面板填入 DeepSeek API Key（仅保存在本机），或设置环境变量 `DEEPSEEK_API_KEY`。
2. 需要时把「复制系统提示词」得到的工具卡片粘给模型。
3. 模型返回 `[{ "name": "工具名", "args": {...} }]`，依次送到 `rpc.invoke` 即可。

## 6. 常见问题

- **HEVC / AV1 / 4K 无法实时预览**：预览会自动生成 H.264 代理；导出始终使用原片。可调用 `proxy.build` 手动触发。
- **导出失败**：调用 `export.status` 查看 `tail`；先用 `export.frame` 逐帧核对画面。
- **无音轨视频**：可以直接导出，音频链会自动跳过无音轨素材。
