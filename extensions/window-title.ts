/**
 * window-title —— 接管终端/窗口标题
 *
 * 背景：pi 自己会往 stdout 发 `\x1B]0;<标题>\x07`，
 *   标题 = `${APP_TITLE} - ${sessionName} - ${cwdBasename}`（无 session 名时省掉中间段）
 *   而 APP_TITLE 在没设 piConfig.name 时固定是 "π" → 于是窗口标题显示成 `π - week`。
 *
 * 本扩展在 pi 每次设置标题之后用 ctx.ui.setTitle() 覆盖它，格式完全由你自己定。
 *
 * 安装：~/.pi/agent/extensions/（全局）或 .pi/extensions/（项目）
 * 生效：重启 pi（重新加载扩展）。
 * 调整：改下面 buildTitle() 即可，一行就能改。
 *
 * 注意：ExtensionContext 在 newSession / fork / switchSession / reload 之后是「stale」的，
 *   再碰 ctx.ui.* 会抛 "This extension ctx is stale after session replacement or reload"。
 *   所以这里 (1) 只在 tui/rpc 模式下动作，(2) 每次事件都刷新 currentCtx，
 *   (3) 延迟补写只通过 currentCtx 取当前 ctx，(4) session_shutdown 时清掉所有定时器。
 */

import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// ── 想固定成一个死标题就填字符串，例如 "work"；留 null 表示用下面的动态格式 ──
const FIXED_TITLE: string | null = null;

/** 动态标题格式：按需改这里 */
function buildTitle(pi: ExtensionAPI): string {
	if (FIXED_TITLE) return FIXED_TITLE;

	const dir = path.basename(process.cwd());   // 当前目录名，如 week
	const session = pi.getSessionName();        // 会话名，未命名时为空

	return session ? `${session} · pi code · ${dir}` : `pi code · ${dir}`;
}

export default function (pi: ExtensionAPI) {
	let currentCtx: ExtensionContext | null = null;
	const timers = new Set<ReturnType<typeof setTimeout>>();

	const clearTimers = () => {
		for (const t of timers) clearTimeout(t);
		timers.clear();
	};

	/** 用「当前有效」的 ctx 写标题；任何 stale / 无 UI 的情况都静默跳过。 */
	const apply = (ctx?: ExtensionContext | null) => {
		if (ctx) currentCtx = ctx;
		const target = currentCtx;
		if (!target) return;
		// json / print 模式没有 UI，setTitle 没有意义，也不该冒 stale 风险
		if (target.mode !== "tui" && target.mode !== "rpc") return;
		try {
			target.ui.setTitle(buildTitle(pi));
		} catch {
			// ctx 已被 session replacement / reload 作废 —— 丢掉它，等下一个事件带新的来
			if (currentCtx === target) currentCtx = null;
		}
	};

	// pi 在自己初始化/换 session 之后会重设标题，这里补几拍确保最后一次写的是我们
	const reassert = (delays: number[]) => {
		for (const ms of delays) {
			const t = setTimeout(() => {
				timers.delete(t);
				apply();               // 用最新的 currentCtx，而不是捕获的旧 ctx
			}, ms);
			timers.add(t);
		}
	};

	pi.on("session_start", (_event, ctx) => {
		clearTimers();
		currentCtx = ctx;
		apply(ctx);
		reassert([300, 1500, 4000]); // 盖掉 pi 启动后期的内置写标题
	});

	pi.on("session_info_changed", (_event, ctx) => apply(ctx)); // 会话改名
	pi.on("agent_start", (_event, ctx) => apply(ctx));
	pi.on("agent_settled", (_event, ctx) => apply(ctx));

	// 退出/换 session 前清干净，避免定时器在 ctx 作废之后才触发
	pi.on("session_shutdown", () => {
		clearTimers();
		currentCtx = null;
	});
}
