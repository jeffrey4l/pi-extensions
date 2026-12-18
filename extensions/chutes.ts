/**
 * chutes — Chutes AI（https://chutes.ai）provider：OpenAI 兼容 + 自动发现模型
 *
 * 为什么需要这个扩展：Chutes 的推理网关（https://llm.chutes.ai/v1）是 OpenAI 兼容的，
 * 但模型目录会变（TEE 模型上下架频繁），而且 `/v1/models` 已经返回了 pi 需要的全部元数据
 * （价格、上下文窗口、最大输出、输入模态、是否支持 reasoning/tools），所以做成带
 * `refreshModels` 的动态 provider，而不是手写静态 models.json。
 *
 * 凭据：本扩展不硬编码 apiKey。`apiKey: "$CHUTES_API_KEY"` 让 pi 支持 `CHUTES_API_KEY`
 * 环境变量和 `/login chutes`（存到 ~/.pi/agent/auth.json 的 chutes.key，格式 cpk_...）。
 * refreshModels 自己发 HTTP 请求时按下面顺序取 key：
 *   1. 环境变量 CHUTES_API_KEY
 *   2. ~/.pi/agent/auth.json 里的 chutes.key
 *   3. ~/.pi/agent/models.json 里 chutes.apiKey
 * 注意：`/v1/models` 本身是公开的（无 key 也能 200），所以没有 key 时目录也能刷出来，
 * 只是没有凭据的 provider 不会出现在 /model 里。
 *
 * 生效：放进 ~/.pi/agent/extensions/ 后重启 pi，或在会话里 /reload。
 * 刷新：启动时、`pi update --models`、打开 /model 都会触发一次发现。
 *
 * 离线/探测环境不通时：成功拉到的列表会写进 `~/.pi/agent/chutes-models.cache.json`，
 * 之后 fetch 失败就退回这份缓存（原因同 lengjing.ts：Orca 的模型探测是同步/子进程环境，
 * 没有静态 models 或缓存时整个 provider 会从 /model 里消失）。
 */

import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const BASE_URL = "https://llm.chutes.ai/v1";
const AGENT_DIR =
  process.env.PI_CODING_AGENT_DIR ?? process.env.PI_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const CACHE_FILE = join(AGENT_DIR, "chutes-models.cache.json");
const FETCH_TIMEOUT_MS = 8000;

const DEFAULT_CONTEXT_WINDOW = 131072;
const DEFAULT_MAX_TOKENS = 16384;

// Chutes 的 thinking 控制：chat_template_kwargs.thinking / enable_thinking，
// 或头 X-Enable-Thinking: true。这里用 pi 的 chat-template 形式，开/关都显式传
// thinking 布尔值（部分模板默认开思考，不传 false 关不掉）。
const COMPAT = {
  supportsStore: false,
  supportsStrictMode: false,
  thinkingFormat: "chat-template",
  chatTemplateKwargs: {
    thinking: { $var: "thinking.enabled" },
  },
};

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
    process.env.CHUTES_API_KEY ??
    readCredential("auth.json", (json) => json?.chutes?.key) ??
    readCredential("models.json", (json) => json?.providers?.chutes?.apiKey)
  );
}

type ChutesModel = {
  id: string;
  name?: string;
  price?: {
    input?: { usd?: number };
    output?: { usd?: number };
    input_cache_read?: { usd?: number };
  };
  pricing?: { prompt?: number; completion?: number; input_cache_read?: number };
  context_length?: number;
  max_model_len?: number;
  max_output_length?: number;
  input_modalities?: string[];
  output_modalities?: string[];
  supported_features?: string[];
};

type DiscoveredModel = {
  id: string;
  name: string;
  reasoning: boolean;
  input: Array<"text" | "image">;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
};

function positive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function toModel(entry: ChutesModel): DiscoveredModel {
  const contextWindow = positive(
    entry.max_model_len ?? entry.context_length,
    DEFAULT_CONTEXT_WINDOW,
  );
  const maxTokens = Math.min(
    positive(entry.max_output_length, DEFAULT_MAX_TOKENS),
    contextWindow,
  );
  const features = new Set(entry.supported_features ?? []);
  const input: Array<"text" | "image"> = ["text"];
  if ((entry.input_modalities ?? []).includes("image")) input.push("image");
  // pricing 是 USD / 百万 token（与 pi 的 cost 单位一致）；price.usd 是旧字段，优先 pricing
  const priceInput = entry.pricing?.prompt ?? entry.price?.input?.usd;
  const priceOutput = entry.pricing?.completion ?? entry.price?.output?.usd;
  const priceCacheRead = entry.pricing?.input_cache_read ?? entry.price?.input_cache_read?.usd;
  return {
    id: entry.id,
    name: entry.id,
    reasoning: features.has("reasoning"),
    input,
    cost: {
      input: positive(priceInput, 0),
      output: positive(priceOutput, 0),
      cacheRead: positive(priceCacheRead, 0),
      cacheWrite: 0,
    },
    contextWindow,
    maxTokens,
  };
}

function readCache(): DiscoveredModel[] {
  try {
    const cached = JSON.parse(readFileSync(CACHE_FILE, "utf8")) as { models?: unknown };
    if (!Array.isArray(cached?.models)) return [];
    return cached.models.filter(
      (m): m is DiscoveredModel => typeof m?.id === "string" && m.id.length > 0,
    );
  } catch {
    return [];
  }
}

function writeCache(models: DiscoveredModel[]): void {
  try {
    writeFileSync(
      CACHE_FILE,
      `${JSON.stringify({ fetchedAt: new Date().toISOString(), models }, null, 2)}\n`,
      { mode: 0o600 },
    );
  } catch {
    // 缓存写不进去不影响本次结果
  }
}

async function fetchModels(apiKey: string | undefined, signal?: AbortSignal): Promise<DiscoveredModel[]> {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const response = await fetch(`${BASE_URL}/models`, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
  });
  if (!response.ok) throw new Error(`chutes /models ${response.status}`);

  const { data } = (await response.json()) as { data?: ChutesModel[] };
  const seen = new Set<string>();
  const models: DiscoveredModel[] = [];
  for (const entry of data ?? []) {
    const id = entry?.id;
    if (!id || seen.has(id)) continue;
    // 只保留 chat（文本输出）模型，图片/视频/音频/embedding 类不进 /model
    const outputs = entry.output_modalities;
    if (outputs && !outputs.includes("text")) continue;
    if (/(embed|rerank|whisper|tts|speech|audio|image|video|flux|seedream|seedance)/i.test(id)) continue;
    seen.add(id);
    models.push(toModel(entry));
  }
  models.sort((a, b) => a.id.localeCompare(b.id));
  return models;
}

export default function (pi: ExtensionAPI) {
  // 同 lengjing：把上次成功的列表当静态 models 传进去，保证 RPC 同步获取模型列表时
  // 不会因 refreshModels 还没跑完而拿到空列表。
  const cached = readCache();
  pi.registerProvider("chutes", {
    name: "Chutes",
    baseUrl: BASE_URL,
    api: "openai-completions",
    apiKey: "$CHUTES_API_KEY",
    compat: COMPAT,
    ...(cached.length > 0 ? { models: cached } : {}),
    async refreshModels({ signal }: { signal?: AbortSignal }) {
      try {
        const models = await fetchModels(resolveApiKey(), signal);
        if (models.length > 0) writeCache(models);
        return models;
      } catch (error) {
        const cachedModels = readCache();
        if (cachedModels.length > 0) return cachedModels;
        throw error;
      }
    },
  });
}
