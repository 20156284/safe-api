import { dirname, join } from "node:path";
import type { Subprocess } from "bun";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { readLines } from "../broker/lines";
import { tempEnv } from "./state";

const DAEMON = join(dirname(import.meta.dir), "broker", "mobile.ts");
const REQUEST_TIMEOUT_MS = 180_000;
const ACTIONS = ["list", "launch", "screen", "tap", "swipe", "alias", "doubleTap", "longPress", "back", "type",
	"iosClaim", "openLocal", "rotate", "iosRelease", "deviceStatus"] as const;
const READ_ACTIONS = new Set(["list","screen","deviceStatus"]);

type Reply = { ok: true } & Record<string, unknown> | { ok: false; error: string };

interface Params {
	action: (typeof ACTIONS)[number];
	repo?: string;
	url?: string;
	orientation?: "portrait" | "landscape";
	inputRef?: string;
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
	readonly owner = "omp-" + crypto.randomUUID();
	constructor(private cwd: string) {}

	async request(body: object, signal: AbortSignal | undefined): Promise<Reply> {
		if (this.#pending.size) return {ok:false,error:"MOBILE_BUSY"};
		if (signal?.aborted) return {ok:false,error:"ABORTED"};
		const env = await tempEnv(this.cwd);
		if (signal?.aborted) return {ok:false,error:"ABORTED"};
		if (this.#pending.size) return {ok:false,error:"MOBILE_BUSY"};
		const proc = this.#start(env);
		const seq = ++this.#seq;
		const { promise, resolve } = Promise.withResolvers<Reply>();
		this.#pending.set(seq, resolve);
		const fail = (error: string) => {
			if (!this.#pending.has(seq)) return;
			this.#pending.delete(seq);
			if (this.#proc === proc) this.stop();
			resolve({ ok: false, error });
		};
		const timer = setTimeout(() => fail("MOBILE_TIMEOUT"), REQUEST_TIMEOUT_MS);
		const abort = () => fail("ABORTED");
		signal?.addEventListener("abort", abort, { once: true });
		try {
			proc.stdin.write(`${JSON.stringify({ seq, ...body })}\n`);
			await proc.stdin.flush();
		} catch {
			fail("MOBILE_UNAVAILABLE");
		}
		return promise.finally(() => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
		});
	}

	stop(): void {
		const old = this.#proc;
		this.#proc = undefined;
		old?.kill();
		for (const resolve of this.#pending.values()) resolve({ ok: false, error: "MOBILE_UNAVAILABLE" });
		this.#pending.clear();
	}

	#start(tmp: Record<string, string>): Subprocess<"pipe", "pipe", "ignore"> {
		if (this.#proc?.exitCode === null) return this.#proc;
		const bun = Bun.which("bun");
		const node = Bun.which("node");
		if (!bun || !node) throw new Error("safe_mobile: bun/node not found");
		const env: Record<string, string> = {
			PATH: [...new Set([dirname(node), dirname(bun), "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(":"),
			HOME: process.env.HOME ?? "",
		};
		for (const key of ["SAFE_MOBILE_CONFIG", "ANDROID_HOME"]) if (process.env[key]) env[key] = process.env[key];
		Object.assign(env, tmp);
		env.ANDROID_HOME ??= join(env.HOME,"Library/Android/sdk");
		env.SAFE_OMP_CWD = this.cwd;
		env.SAFE_OMP_PID = String(process.pid);
		env.SAFE_OMP_OWNER = this.owner;
		const proc = Bun.spawn([bun, "--no-env-file", DAEMON], { cwd: dirname(DAEMON), env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
		this.#proc = proc;
		void this.#pump(proc).catch(() => { if (this.#proc === proc) this.stop(); });
		return proc;
	}

	async #pump(proc: Subprocess<"pipe", "pipe", "ignore">): Promise<void> {
		for await (const line of readLines(proc.stdout)) {
			if (this.#proc !== proc) return;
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
		if (this.#proc !== proc) return;
		this.#proc = undefined;
		for (const resolve of this.#pending.values()) resolve({ ok: false, error: "MOBILE_UNAVAILABLE" });
		this.#pending.clear();
	}
}

export function registerMobile(pi: ExtensionAPI): void {
	const z = pi.zod;
	const daemons = new Map<string, MobileDaemon>();

	pi.registerTool({
		name: "safe_mobile",
		label: "Safe Mobile",
		loadMode: "essential",
		description: [
			"For the authorized 5T and 8T phones, call deviceStatus with no other arguments. Read-only, no list or lease needed. ready means USB/ADB authorized only. No physical device control, installation, screenshots or app testing.",
			"Operate a local simulator through the masking broker. First list {repo}. For iPhone Safari only: iosClaim creates a fresh exclusive iPhone simulator. openLocal {url} only accepts http://127.0.0.1:PORT/... on ports >=1024. Use screen {app:'Safari'}, tap {id}, swipe, rotate {orientation:'portrait'|'landscape'}, then read a fresh screen. Always iosRelease to remove just this simulator. No Android pool for iOS. Never specify a device ID.",
			"For Android:",
			"First list {repo} to select a project. Use returned pool claim --pid PID --who WHO and release with same values. Only use leased emulator. Actions: doubleTap/longPress {id}, back {app}, type {app,inputRef} local synthetic test input only (may appear in local process arguments), list (apps and aliases), launch {app}, screen {app}, tap {id}, swipe {app, direction}, alias {alias}.",
			"screen returns elements with role, x/y/w/h, a temporary id and state. Text is never returned: `chars` is the visible text length and `key` is a screen-local opaque identifier.",
			"Focus on layout and interaction, not content. Ids are valid only for the latest screen; after any tap/swipe/launch/alias, or on STALE_ID / SCREEN_CHANGED / APP_NOT_FOREGROUND, call screen again.",
			"Flutter fields: prefer Marionette enter_text(key,input) for synthetic public test data. Never pass private inputRef values, credentials or personal data to other tools. If focus cannot be verified, stop private entry. Never guess opaque aliases. Only run labels whose effects are understood and authorized. No raw outputs, arbitrary devices or commands.",
		].join(" "),
		parameters: z.object({
			action: z.enum(ACTIONS),
			repo: z.string().optional(),
			url: z.string().describe("Loopback test page only (openLocal)").optional(),
			orientation: z.enum(["portrait", "landscape"]).optional(),
			inputRef: z.string().optional(),
			app: z.string().describe("Configured app name (launch/screen/swipe)").optional(),
			id: z.string().describe("Element id from the latest screen (tap)").optional(),
			direction: z.enum(["up", "down", "left", "right"]).describe("Swipe direction (swipe)").optional(),
			alias: z.string().describe("Configured alias name (alias)").optional(),
		}),
		approval: args => ((args as Partial<Params>).action && READ_ACTIONS.has((args as Params).action) ? "read" : "write"),
		async execute(_toolCallId, params: Params, signal, _onUpdate, ctx) {
			if (params.action === "deviceStatus" && Object.keys(params).some(key => key !== "action"))
				throw new Error("safe_mobile: REQUEST_INVALID");
			const session = ctx.sessionManager.getSessionId() + ":" + ctx.cwd;
			let daemon = daemons.get(session);
			if (!daemon) { daemon = new MobileDaemon(ctx.cwd); daemons.set(session, daemon); }
			const { action, ...rest } = params;
			const reply = await daemon.request({ ...rest, op: action }, signal);
			if (!reply.ok) throw new Error(`safe_mobile: ${reply.error}`);
			const { ok: _ok, seq: _seq, elements, ...summary } = reply;
			const lines = Array.isArray(elements) ? elements.map(el => JSON.stringify(el)) : [];
			const header = `safe_mobile ${action} (masked): ${JSON.stringify(summary)}`;
			return {
				content: [{ type: "text", text: [header, ...lines].join("\n") }],
				details: { action, masked:true, count: lines.length },
			};
		},
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		const session = ctx.sessionManager.getSessionId() + ":" + ctx.cwd;
		daemons.get(session)?.stop();
		daemons.delete(session);
	});
}
