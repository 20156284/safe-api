import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { registerMobile } from "./mobile";
import { isOn, setOn, tempEnv } from "./state";

const BROKER_DIR = join(dirname(import.meta.dir), "broker");
const HARD_TIMEOUT_MS = 120_000;
// 不脫敏：本身已脫敏或只回寫入結果、路徑、待辦的工具
const SKIP_TOOLS: Record<string, true> = {
	safe_api: true,
	safe_mobile: true,
	edit: true,
	write: true,
	todo: true,
	ask: true,
	wait: true,
	glob: true,
	yield: true,
	checkpoint: true,
	rewind: true,
};
// 讀本機檔案的工具只做格式識別，不把整段 JSON 換假，否則 package.json 之類會被改壞
const FILE_TOOLS: Record<string, true> = { read: true, grep: true, find: true, lsp: true, ast_grep: true, ast_edit: true };
const NETWORK_HINT = /https?:\/\/|\bcurl\b|\bwget\b|\bhttpie\b|\bfetch\(|\brequests\.|\baxios\b/;

type BrokerReply =
	| { ok: true; endpoints: unknown[] }
	| { ok: true; texts: string[] }
	| { ok: true; endpoint: string; status: number; dropped: number; data?: unknown; error?: string }
	| { ok: false; error: string };

/** broker 跑在獨立進程：OMP 只拿到它脫敏後的 stdout，stderr 丟棄，環境變量只給最小集合。 */
export async function runBroker(request: object, signal: AbortSignal | undefined, cwd = process.cwd()): Promise<BrokerReply> {
	const bun = Bun.which("bun");
	if (!bun) throw new Error("safe_api: bun not found");
	const env: Record<string, string> = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: process.env.HOME ?? "" };
	Object.assign(env, await tempEnv(cwd));
	if (process.env.SAFE_API_CONFIG) env.SAFE_API_CONFIG = process.env.SAFE_API_CONFIG;
	const proc = Bun.spawn([bun, "--no-env-file", join(BROKER_DIR, "main.ts")], {
		cwd: BROKER_DIR,
		env,
		stdin: new Blob([JSON.stringify(request)]),
		stdout: "pipe",
		stderr: "ignore",
		signal: AbortSignal.any([AbortSignal.timeout(HARD_TIMEOUT_MS), ...(signal ? [signal] : [])]),
	});
	const stdout = await new Response(proc.stdout).text();
	const code = await proc.exited;
	try {
		return JSON.parse(stdout) as BrokerReply;
	} catch {
		throw new Error(`safe_api: broker failed (exit ${code})`);
	}
}

export async function maskToolTexts(
	tool: string, args: unknown, texts: string[], cwd: string, signal: AbortSignal,
): Promise<string[]> {
	if (!texts.length) return [];
	const input = JSON.stringify(args ?? {});
	const structured = Object.hasOwn(FILE_TOOLS, tool)
		? /"path":"https?:\/\//.test(input)
		: tool === "bash" || tool === "eval" ? NETWORK_HINT.test(input) : true;
	const reply = await runBroker({ op: "mask", texts, structured }, signal, cwd);
	if (!reply.ok || !("texts" in reply) || !Array.isArray(reply.texts) ||
		reply.texts.length !== texts.length || reply.texts.some(value => typeof value !== "string"))
		throw new Error("MASK_FAILED");
	return reply.texts;
}

interface Params {
	endpoint?: string;
	query?: Record<string, string | number | boolean>;
}

interface Details {
	endpoint?: string;
	status?: number;
	dropped?: number;
	count?: number;
}

export default function (pi: ExtensionAPI) {
	const z = pi.zod;

	pi.registerTool({
		name: "safe_api",
		label: "Safe API",
		// 常駐頂層工具：放進 xd:// 按需加載時，工具多的會話裡模型常常注意不到
		loadMode: "essential",
		description: [
			"Fetch a pre-configured read-only API endpoint through a local masking broker and return sanitized JSON.",
			"Only whitelisted fields are returned; IDs are consistent pseudonyms, sensitive text is fake text (same length/newlines, may contain '*').",
			"Call with no endpoint to list configured endpoints and their allowed query parameters. Arbitrary URLs are not accepted.",
		].join(" "),
		parameters: z.object({
			endpoint: z.string().describe("Configured endpoint name; omit to list endpoints").optional(),
			query: z
				.record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
				.describe("Allowed query parameters for the endpoint")
				.optional(),
		}),
		approval: "read",
		async execute(_toolCallId, params: Params, signal, _onUpdate, ctx): Promise<{ content: { type: "text"; text: string }[]; details: Details }> {
			const reply = await runBroker(
				params.endpoint ? { op: "call", endpoint: params.endpoint, query: params.query } : { op: "list" },
				signal, ctx.cwd,
			);
			if (!reply.ok) throw new Error(`safe_api: ${reply.error}`);
			if ("endpoints" in reply) {
				return {
					content: [{ type: "text", text: JSON.stringify(reply.endpoints, null, 2) }],
					details: { count: reply.endpoints.length },
				};
			}
			if (!("endpoint" in reply)) throw new Error("safe_api: unexpected broker reply");
			const header = [
				`safe_api ${reply.endpoint}: HTTP ${reply.status}`,
				reply.error,
				reply.dropped ? `dropped ${reply.dropped} unconfigured field(s)` : undefined,
			]
				.filter(Boolean)
				.join(" · ");
			const body = reply.data === undefined ? "" : `\n${JSON.stringify(reply.data, null, 2)}`;
			return {
				content: [{ type: "text", text: header + body }],
				details: { endpoint: reply.endpoint, status: reply.status, dropped: reply.dropped },
			};
		},
	});

	registerMobile(pi);

	const showStatus = async (ctx: ExtensionContext) => {
		ctx.ui.setStatus("ompsafe", (await isOn(ctx.cwd)) ? "safe:on" : "safe:off");
	};

	pi.on("session_start", async (_event, ctx) => showStatus(ctx));

	pi.registerCommand("ompsafe", {
		description: "本專案的工具結果脫敏開關（on / off / status）",
		getArgumentCompletions: prefix =>
			["on", "off", "status"].filter(v => v.startsWith(prefix)).map(v => ({ value: v, label: v })),
		handler: async (args, ctx) => {
			if (process.env.SAFE_API_ALWAYS_ON === "1") {
				ctx.ui.notify("omp-safe 隔離會話固定開啟脫敏", "info");
				return;
			}
			const current = await isOn(ctx.cwd);
			let choice = args.trim();
			if (choice !== "on" && choice !== "off" && choice !== "status") {
				const picked = await ctx.ui.select(`本專案脫敏：目前${current ? "開啟" : "關閉"}`, [
					{ label: "on", description: "開啟：工具回來的資料先脫敏再交給模型" },
					{ label: "off", description: "關閉一般過濾，safe_mobile 與 safe_api 仍脫敏" },
				]);
				if (!picked) return;
				choice = picked;
			}
			if (choice !== "status") await setOn(ctx.cwd, choice === "on");
			await showStatus(ctx);
			ctx.ui.notify(`本專案脫敏：${(await isOn(ctx.cwd)) ? "開啟" : "關閉"}（${ctx.cwd}）`, "info");
		},
	});

	// 開啟時：工具結果在進入模型上下文和會話記錄之前，交給 broker 進程脫敏；失敗就整段隱藏
	pi.on("tool_result", async (event, ctx) => {
		if (Object.hasOwn(SKIP_TOOLS, event.toolName)) return;
		const hidden = () => ({
			content: [{ type: "text" as const, text: "[ompsafe] 脫敏失敗，結果已隱藏" }],
			details: { ompsafe: "hidden" },
			isError: true,
		});
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const mask = async () => {
			if (!(await isOn(ctx.cwd))) return;
			const texts = event.content.flatMap(block => block.type === "text" ? [block.text] : []);
			const masked = await maskToolTexts(event.toolName, event.input, texts, ctx.cwd, controller.signal);
			let index = 0;
			return {
				content: event.content.map(block => ({
					type: "text" as const,
					text: block.type === "text" ? masked[index++] : "[ompsafe] 已移除非文字結果",
				})),
				details: { ompsafe: "masked" },
			};
		};
		try {
			// 在宿主的工具結果處理期限前回覆。出錯或逾時都不沿用原結果。
			return await Promise.race([mask(), new Promise<ReturnType<typeof hidden>>(resolve => {
				timer = setTimeout(() => { controller.abort(); resolve(hidden()); }, 12_000);
			})]);
		} catch {
			return hidden();
		} finally {
			if (timer) clearTimeout(timer);
		}
	});
}
