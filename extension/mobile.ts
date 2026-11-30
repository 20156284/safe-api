import { dirname, join } from "node:path";
import type { Subprocess } from "bun";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { readLines } from "../broker/lines";
import { isOn } from "./state";

const DAEMON = join(dirname(import.meta.dir), "broker", "mobile.ts");
const REQUEST_TIMEOUT_MS = 180_000;
const ACTIONS = ["list", "launch", "screen", "tap", "swipe", "alias"] as const;
const READ_ACTIONS: Record<string, true> = { list: true, screen: true };

type Reply = { ok: true } & Record<string, unknown> | { ok: false; error: string };

interface Params {
	action: (typeof ACTIONS)[number];
	app?: string;
	id?: string;
	direction?: "up" | "down" | "left" | "right";
	alias?: string;
}

/** 常駐 broker/mobile.ts：原版 Mobile MCP 是它的子程序，本進程只收到過濾後的 JSON 行，stderr 丟棄。 */
class MobileDaemon {
	#proc: Subprocess<"pipe", "pipe", "ignore"> | undefined;
	#pending = new Map<number, (reply: Reply) => void>();
	#seq = 0;

	async request(body: object, signal: AbortSignal | undefined): Promise<Reply> {
		const proc = this.#start();
		const seq = ++this.#seq;
		const { promise, resolve } = Promise.withResolvers<Reply>();
		this.#pending.set(seq, resolve);
		const fail = (error: string) => {
			this.#pending.delete(seq);
			resolve({ ok: false, error });
		};
		const timer = setTimeout(() => fail("MOBILE_TIMEOUT"), REQUEST_TIMEOUT_MS);
		signal?.addEventListener("abort", () => fail("ABORTED"), { once: true });
		proc.stdin.write(`${JSON.stringify({ seq, ...body })}\n`);
		proc.stdin.flush();
		return promise.finally(() => clearTimeout(timer));
	}

	stop(): void {
		this.#proc?.kill();
		this.#proc = undefined;
	}

	#start(): Subprocess<"pipe", "pipe", "ignore"> {
		if (this.#proc) return this.#proc;
		const bun = Bun.which("bun");
		const node = Bun.which("node");
		if (!bun || !node) throw new Error("safe_mobile: bun/node not found");
		const env: Record<string, string> = {
			PATH: [...new Set([dirname(node), dirname(bun), "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(":"),
			HOME: process.env.HOME ?? "",
		};
		for (const key of ["SAFE_MOBILE_CONFIG", "ANDROID_HOME"]) if (process.env[key]) env[key] = process.env[key];
		const proc = Bun.spawn([bun, "--no-env-file", DAEMON], { cwd: dirname(DAEMON), env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
		this.#proc = proc;
		this.#pump(proc);
		return proc;
	}

	async #pump(proc: Subprocess<"pipe", "pipe", "ignore">): Promise<void> {
		for await (const line of readLines(proc.stdout)) {
			let message: { seq?: number } & Reply;
			try {
				message = JSON.parse(line);
			} catch {
				continue;
			}
			const resolve = this.#pending.get(message.seq ?? -1);
			this.#pending.delete(message.seq ?? -1);
			resolve?.(message);
		}
		if (this.#proc === proc) this.#proc = undefined;
		for (const resolve of this.#pending.values()) resolve({ ok: false, error: "MOBILE_UNAVAILABLE" });
		this.#pending.clear();
	}
}

export function registerMobile(pi: ExtensionAPI): void {
	const z = pi.zod;
	const daemon = new MobileDaemon();

	pi.registerTool({
		name: "safe_mobile",
		label: "Safe Mobile",
		loadMode: "essential",
		description: [
			"Operate a pre-configured app on a local iOS simulator / Android emulator through a local filtering broker.",
			"Actions: list (configured apps and aliases), launch {app}, screen {app}, tap {id}, swipe {app, direction}, alias {alias}.",
			"screen returns elements with role, x/y/w/h, a temporary id and state. When masking is on, text is never returned: `chars` is the visible text length and `key` is a developer accessibility id when safe.",
			"Focus on layout and interaction, not content. Ids are valid only for the latest screen; after any tap/swipe/launch/alias, or on STALE_ID / SCREEN_CHANGED / APP_NOT_FOREGROUND, call screen again.",
			"No screenshots, logs, raw trees, arbitrary devices, apps or commands.",
		].join(" "),
		parameters: z.object({
			action: z.enum(ACTIONS),
			app: z.string().describe("Configured app name (launch/screen/swipe)").optional(),
			id: z.string().describe("Element id from the latest screen (tap)").optional(),
			direction: z.enum(["up", "down", "left", "right"]).describe("Swipe direction (swipe)").optional(),
			alias: z.string().describe("Configured alias name (alias)").optional(),
		}),
		approval: args => ((args as Partial<Params>).action && READ_ACTIONS[(args as Params).action] ? "read" : "write"),
		async execute(_toolCallId, params: Params, signal, _onUpdate, ctx) {
			const masked = await isOn(ctx.cwd);
			const { action, ...rest } = params;
			const reply = await daemon.request({ op: action, ...rest, masked }, signal);
			if (!reply.ok) throw new Error(`safe_mobile: ${reply.error}`);
			const { ok: _ok, seq: _seq, elements, ...summary } = reply;
			const lines = Array.isArray(elements) ? elements.map(el => JSON.stringify(el)) : [];
			const header = `safe_mobile ${action}${masked ? " (masked)" : ""}: ${JSON.stringify(summary)}`;
			return {
				content: [{ type: "text", text: [header, ...lines].join("\n") }],
				details: { action, masked, count: lines.length },
			};
		},
	});

	pi.on("session_shutdown", async () => daemon.stop());
}
