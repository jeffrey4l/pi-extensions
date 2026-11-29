# pi-extensions

[pi](https://github.com/earendil-works/pi) 编码 agent 的个人扩展集合。每个文件是一个独立扩展，
互不依赖，可以只装其中几个。

| 扩展 | 一句话作用 |
|---|---|
| [`extensions/lengjing.ts`](extensions/lengjing.ts) | 注册 `lengjing` provider，从 OpenAI 兼容的 `/v1/models` 自动发现模型 |
| [`extensions/time-context.ts`](extensions/time-context.ts) | 间隔很久后的新消息，自动在末尾追加当前绝对时间 |
| [`extensions/window-title.ts`](extensions/window-title.ts) | 接管终端窗口标题，格式自定 |

## 安装

pi 会加载两个目录下的 `*.ts` 扩展：

- 全局：`~/.pi/agent/extensions/`
- 项目：`<project>/.pi/extensions/`

```bash
# 全部装到全局
cp extensions/*.ts ~/.pi/agent/extensions/

# 或者只装一个
cp extensions/time-context.ts ~/.pi/agent/extensions/
```

装完重启 pi，或在会话里 `/reload` 生效（`window-title` / `time-context` 建议直接重启，
`/reload` 后 `ExtensionContext` 会作废，扩展已在代码里做了兜底）。

## 各扩展说明

### lengjing.ts — 按 API 自动发现模型

`models.json` 是静态清单，pi 不会去猜一个自定义 provider 有哪些模型；而 `/v1/models`
只返回 id，不返回上下文长度、价格、是否支持 thinking、输入模态这些 pi 必需的元数据。
这个扩展注册一个带 `refreshModels` 的 provider，自己发请求并用本地兜底表补齐元数据。

- **baseURL**：`https://ai.yingjicloudtech.cn/v1`（改源码里的 `BASE_URL`）
- **凭据**（按顺序，不硬编码在源码里）：
  1. 环境变量 `LENGJING_API_KEY`
  2. `~/.pi/agent/auth.json` 的 `lengjing.key`（`/login` 写入）
  3. `~/.pi/agent/models.json` 的 `providers.lengjing.apiKey`
- **触发时机**：pi 启动、`pi update --models`、打开 `/model` 各刷新一次。
- **离线/探测环境兜底**：成功拉到的列表写到 `~/.pi/agent/lengjing-models.cache.json`（0600），
  fetch 失败（超时 8s、DNS/代理不通、`/models` 非 200）时退回这份缓存。
  **这条是必需的**：Orca 的模型探测是在它自己拼的环境里跑 `pi --list-models` 子进程，
  网络/代理策略和交互式 pi 不一定一致；探测失败时若直接抛错，provider 会带着 0 个模型
  注册，Orca 的 `/model` 里就只剩内置的 provider（现象：只看到 `opencode-go`）。
- **过滤**：只保留 `supported_endpoint_types` 含 `openai` 的条目，并排除
  `seedream / seedance / image / tts / asr / embed / rerank / video …` 等非 chat 模型。
- **兜底表**：`CONTEXT_WINDOWS`（按 id 正则匹配上下文长度）、`IMAGE_MODELS`（哪些算多模态）。
  `/v1/models` 新增模型时，命中不了兜底表就走默认值（131072 / 纯文本），按需往表里加一行。

### time-context.ts — 时间上下文自动追加

只在「用户真正发来新输入」且「距上一条消息超过 `MIN_GAP_MS`（默认 1 小时）」时，
把当前绝对时间追加到消息末尾：

```
…用户输入…

当前时间：2026-05-18 周日 14:30:45 GMT+8（距上条消息约 3 小时 12 分）
```

- **为什么**：resume / 长时间会话里，模型对「今天」「刚才」这类相对时间没有锚点。
- **不做关键词判断**：间隔够久就追加 —— 「练啥」「记录一下」这种没关键词的话同样依赖当天日期。
- **不追加的情况**：首条消息（会话里还没有真正的对话）、消息里已带 `当前时间：` 标记、`source === "extension"`。
- **可调**：`MIN_GAP_MS`、`TIME_ZONE`（默认本地时区，可写 `Asia/Shanghai` 固定）。

### window-title.ts — 接管窗口标题

pi 自己会写 `\x1B]0;…\x07` 设标题，格式是 `π - <session> - <dir>`；本扩展在它之后用
`ctx.ui.setTitle()` 覆盖成：

```
<session> · pi code · <dir>        # 有名会话
pi code · <dir>                    # 未命名会话
```

- **可调**：`FIXED_TITLE` 填字符串就固定成死标题，或改 `buildTitle()`。
- **只在 `tui` / `rpc` 模式动作**，`json` / `print` 模式不碰。
- **stale ctx 防护**：`newSession / fork / switchSession / reload` 之后旧的 `ExtensionContext`
  会作废，再调 `ctx.ui.*` 会抛错 —— 所以每次事件都刷新 `currentCtx`、延迟补写只经 `currentCtx` 取值、
  `session_shutdown` 时清掉所有定时器。
