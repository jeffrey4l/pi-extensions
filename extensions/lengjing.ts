/**
 * lengjing — 从 OpenAI 兼容的 /v1/models 自动发现模型
 *
 * 为什么需要这个扩展：`models.json` 是静态清单，pi 不会去猜一个自定义 provider
 * 有哪些模型（/v1/models 不返回上下文长度、价格、是否支持 thinking、输入模态这些
 * pi 必需的元数据）。想要"按 API 自动发现"，只能注册带 `refreshModels` 的 provider
 * 扩展，由扩展自己给出这些缺省值。
 *
 * 凭据：本扩展不硬编码 apiKey。refreshModels 自己发 HTTP 请求，按下面顺序取 key：
 *   1. 环境变量 LENGJING_API_KEY
 *   2. ~/.pi/agent/auth.json 里的 lengjing.key（/login 写入，0600）
 *   3. ~/.pi/agent/models.json 里 lengjing.apiKey
 *
 * 生效：放进 ~/.pi/agent/extensions/ 后重启 pi，或在会话里 /reload。
 * 刷新：启动时、`pi update --models`、打开 /model 都会触发一次发现。
 *
 * 离线/探测环境不通时：成功拉到的列表会写进 `~/.pi/agent/lengjing-models.cache.json`，
 * 之后 fetch 失败就退回这份缓存。这一条是必需的 —— Orca 的模型探测（`pi --list-models`）
 * 是在它自己拼的环境里跑的子进程，网络/代理策略和交互式 pi 不一定一致，探测失败时若直接
 * 抛错，Orca 的 /model 里就只剩内置 provider，看起来像"lengjing 没配"。
 */

import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const BASE_URL = "https://ai.yingjicloudtech.cn/v1";
const AGENT_DIR =
  process.env.PI_CODING_AGENT_DIR ?? process.env.PI_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const CACHE_FILE = join(AGENT_DIR, "lengjing-models.cache.json");
const FETCH_TIMEOUT_MS = 8000;

// 从本地配置文件里取秘钥，避免把 key 写进扩展源码
function readCredential(file: string, pick: (json: any) => unknown): string | undefined {
  try {
    const value = pick(JSON.parse(readFileSync(join(AGENT_DIR, file), "utf8")));
    return typeof value === "string" && value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

function resolveApiKey(): string | undefined {
  return (
    process.env.LENGJING_API_KEY ??
    readCredential("auth.json", (json) => json?.lengjing?.key) ??
    readCredential("models.json", (json) => json?.providers?.lengjing?.apiKey)
  );
}

// /v1/models 不返回这些元数据，用下面两张表兜底（按需要自己改）。
// 数值取自 pi 内置目录（openrouter / qwen-token-plan / zai 等同一 id 的公开值），
// 按 id 从具体到宽泛排列，先命中先生效。
const CONTEXT_WINDOWS: Array<[RegExp, number]> = [
  [/^deepseek-v4/i, 1_000_000],
  [/^deepseek-/i, 131072],
  [/^glm-5\.[23]/i, 1_000_000],
  [/^glm-4\.7/i, 204800],
  [/^glm-5/i, 202752],
  [/^kimi-k3/i, 1048576],
  [/^kimi-k2/i, 262144],
  [/^minimax-m2/i, 196608],
  [/^qwen3\.[678]/i, 1_000_000],
  [/^qwen/i, 131072],
  [/^doubao-/i, 131072],
  [/^gpt-6\.2/i, 1_050_000],
  [/^gpt-6\.1/i, 272_000],
  [/^gpt-6/i, 1_050_000],
  [/^gpt-5\.6/i, 272_000],
];
const DEFAULT_CONTEXT_WINDOW = 131072;
const MAX_TOKENS = 32768;

// /v1/models 也不返回输入模态。命中这里才算多模态，其余按纯文本处理。
const IMAGE_MODELS = /(^deepseek-v4\.1|^qwen3\.6-plus|^qwen3\.7-plus|^qwen3\.8|^kimi-k|^gpt-|^glm-5\.3-flash)/i;

// 非 chat 的模型：图片/视频/语音/工作流类，不进 /model
const EXCLUDE_ID = /(seedream|seedance|seededit|hailuo|image|speech|tts|asr|embed|rerank|video|task|flux|wan2)/i;

type EndpointEntry = { id: string; supported_endpoint_types?: string[] };

function inputFor(id: string): Array<"text" | "image"> {
  return IMAGE_MODELS.test(id) ? ["text", "image"] : ["text"];
}

function contextWindowFor(id: string): number {
  for (const [pattern, size] of CONTEXT_WINDOWS) if (pattern.test(id)) return size;
  return DEFAULT_CONTEXT_WINDOW;
}

type DiscoveredModel = {
  id: string;
  name: string;
  reasoning: boolean;
  input: Array<"text" | "image">;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
};

function toModel(id: string): DiscoveredModel {
  return {
    id,
    name: id,
    reasoning: true,
    input: inputFor(id),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: contextWindowFor(id),
    maxTokens: MAX_TOKENS,
  };
}

function readCache(): DiscoveredModel[] {
  try {
    const cached = JSON.parse(readFileSync(CACHE_FILE, "utf8")) as { models?: unknown };
    if (!Array.isArray(cached?.models)) return [];
    return cached.models.filter((m): m is DiscoveredModel => typeof m?.id === "string" && m.id.length > 0);
  } catch {
    return [];
  }
}

function writeCache(models: DiscoveredModel[]): void {
  try {
    writeFileSync(CACHE_FILE, `${JSON.stringify({ fetchedAt: new Date().toISOString(), models }, null, 2)}\n`, {
      mode: 0o600,
    });
  } catch {
    // 缓存写不进去不影响本次结果
  }
}

async function fetchModels(apiKey: string, signal?: AbortSignal): Promise<DiscoveredModel[]> {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const response = await fetch(`${BASE_URL}/models`, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!response.ok) throw new Error(`lengjing /models ${response.status}`);

  const { data } = (await response.json()) as { data?: EndpointEntry[] };
  const seen = new Set<string>();
  const models: DiscoveredModel[] = [];
  for (const entry of data ?? []) {
    const id = entry.id;
    if (!id || seen.has(id)) continue;
    // 只保留声明支持 openai 协议、且看起来是 chat 的模型
    if (!entry.supported_endpoint_types?.includes("openai")) continue;
    if (EXCLUDE_ID.test(id)) continue;
    seen.add(id);
    models.push(toModel(id));
  }
  models.sort((a, b) => a.id.localeCompare(b.id));
  return models;
}

export default function (pi: ExtensionAPI) {
  // 关键：除了 refreshModels（异步），还把上次成功的列表当**静态** models 传进去。
  //
  // 为什么：`pi --mode rpc` 的 `get_available_models` 是同步返回的，扩展里异步的
  // refreshModels 还没跑完时，这个 provider 就带着 0 个模型 → 结果里看不到 lengjing。
  // Orca 的 pi 图形聊天正好用这条 RPC 拿模型列表（modelCatalog 的 live listing），
  // 它又把“会话报的列表”当作权威，于是缓存的/自动发现的型号全被这份空列表盖掉，
  // 现象就是 Orca 的 /model 里只剩 opencode-go。静态 models 让列表从第一帧就存在。
  const cached = readCache();
  pi.registerProvider("lengjing", {
    name: "Lengjing",
    baseUrl: BASE_URL,
    api: "openai-completions",
    ...(cached.length > 0 ? { models: cached } : {}),
    async refreshModels({ signal }: { signal?: AbortSignal }) {
      const apiKey = resolveApiKey();
      if (!apiKey) throw new Error("lengjing: no API key (set LENGJING_API_KEY, or /login)");
      try {
        const models = await fetchModels(apiKey, signal);
        if (models.length > 0) writeCache(models);
        return models;
      } catch (error) {
        // 探测/离线环境下拿不到列表时退回上次成功的结果，避免整个 provider 从 /model 里消失
        const cached = readCache();
        if (cached.length > 0) return cached;
        throw error;
      }
    },
  });
}
