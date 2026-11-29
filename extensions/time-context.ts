/**
 * time-context — 时间上下文自动追加
 *
 * 只在「用户真正发来了新输入」且「距上一条消息已经过去很久」时，把当前绝对时间
 * 追加到消息末尾，让模型（尤其在 resume / 长时间会话里）能准确判断"今天""刚才"
 * 这类相对时间指的是哪一天、几点。
 *
 * 追加条件（全部满足才追加）：
 *   1. 是用户输入，不是扩展/系统注入的消息；
 *   2. 会话已经开始过（首条消息不追加 —— 刚开始聊时模型不需要，也没法判断间隔）；
 *   3. 本条消息距上一条消息的时间超过 MIN_GAP_MS（默认 1 小时）。
 *
 * 不做关键词检查：只要间隔够久就追加，因为"需要时间上下文"这个判断靠关键词
 * 本身就不可靠（"练啥""记录一下"这类都没关键词，却极度依赖当天日期）。
 *
 * 安装：放到 ~/.pi/agent/extensions/ 或项目 .pi/extensions/ 目录，重启 pi 生效。
 * 调阈值：改下方 MIN_GAP_MS。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// 追加到消息末尾的标记（含全角冒号），同时用于幂等判断：已有则不再追加
const MARKER = "当前时间：";

// 距上一条消息超过这个间隔才追加时间（默认 1 小时）
const MIN_GAP_MS = 60 * 60 * 1000;

// 时区：默认本地时区。如需固定时区，改成 "Asia/Shanghai" 等 IANA 时区名。
const TIME_ZONE: string | undefined = undefined;

function formatNow(): string {
  const now = new Date();
  const opts: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZoneName: "short",
  };
  if (TIME_ZONE) opts.timeZone = TIME_ZONE;
  const parts = new Intl.DateTimeFormat("zh-CN", opts).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  // 形如：2026-05-18 周日 14:30:45 GMT+8
  return `${get("year")}-${get("month")}-${get("day")} ${get("weekday")} ${get("hour")}:${get("minute")}:${get("second")} ${get("timeZoneName")}`;
}

function formatGap(ms: number): string {
  const totalMin = Math.floor(ms / 60000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return mins > 0 ? `${hours} 小时 ${mins} 分` : `${hours} 小时`;
  return `${mins} 分钟`;
}

/** 会话里最后一条带时间戳的记录（含助手消息、工具结果等）距现在的毫秒数。 */
function gapSinceLastMessage(ctx: ExtensionContext): number | undefined {
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const raw = (branch[i] as unknown as { timestamp?: unknown } | undefined)?.timestamp;
    if (typeof raw !== "string") continue;
    const ts = Date.parse(raw);
    if (Number.isNaN(ts)) continue;
    return Date.now() - ts;
  }
  return undefined;
}

/** 会话里是否已经有过真正的对话（用户或助手消息）。首条消息时为 false。 */
function hasConversation(ctx: ExtensionContext): boolean {
  for (const entry of ctx.sessionManager.getBranch()) {
    const e = entry as unknown as { type?: string; message?: { role?: string } };
    if (e.type !== "message") continue;
    const role = e.message?.role;
    if (role === "user" || role === "assistant") return true;
  }
  return false;
}

export default function (pi: ExtensionAPI) {
  pi.on("input", async (event, ctx) => {
    // 1. 只处理用户输入，跳过扩展/系统注入的消息
    if (event.source === "extension") {
      return { action: "continue" };
    }

    const text = event.text;

    // 幂等：消息里已带标记就不再追加
    if (text.includes(MARKER)) {
      return { action: "continue" };
    }

    // 2. 会话刚开始（还没有真正的对话）不追加
    if (!hasConversation(ctx)) {
      return { action: "continue" };
    }

    // 3. 距上一条消息不足 MIN_GAP_MS 不追加
    const gap = gapSinceLastMessage(ctx);
    if (gap === undefined || gap < MIN_GAP_MS) {
      return { action: "continue" };
    }

    const stamp = `${MARKER}${formatNow()}（距上条消息约 ${formatGap(gap)}）`;
    return {
      action: "transform",
      text: `${text}\n\n${stamp}`,
    };
  });
}
