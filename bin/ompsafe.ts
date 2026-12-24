import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, sep } from "node:path";
import { isObject } from "../broker/mask";
import { maskToolTexts } from "../extension/index";
import { isOn, setOn } from "../extension/state";

const hidden = "[ompsafe] 無法安全處理結果，內容已隱藏。操作可能已完成，請勿重複執行。";
const redacted = "[ompsafe] 以下為脫敏結果。工具已執行，請勿因攔截提示重複執行。\n";
const block = (reason: string) => ({ decision: "block", reason });

async function directory(raw: unknown) {
	if (typeof raw !== "string" || !isAbsolute(raw)) throw Error();
	const dir = await realpath(raw);
	if (!(await stat(dir)).isDirectory()) throw Error();
	return dir;
}

async function control(action: string) {
	if (!["on", "off", "status"].includes(action)) throw Error();
	const cwd = await directory(process.cwd());
	if (action !== "status") {
		if (process.env.SAFE_API_ALWAYS_ON === "1") throw Error();
		await setOn(cwd, action === "on");
	}
	const active = await isOn(cwd);
	if (action !== "status" && active !== (action === "on")) throw Error();
	console.log(active ? "ompsafe on" : "ompsafe off");
}

function onlySafeTool(name: string) {
	return /^mcp__(?:safe-api|safe_api|orca-safe|orca_safe)__safe_(api|mobile)$/.test(name);
}

function outputText(response: unknown) {
	if (typeof response === "string") return response;
	if (isObject(response) && Array.isArray(response.content)) {
		return response.content.map(part => isObject(part) && part.type === "text" && typeof part.text === "string"
			? part.text : "[ompsafe] 已移除非文字結果").join("\n");
	}
	if (response == null || isObject(response) && ["image", "audio", "file"].includes(String(response.type))) throw Error();
	return JSON.stringify(response);
}

async function codex(event: Record<string, unknown>) {
	const cwd = await directory(event.cwd);
	if (!await isOn(cwd)) return {};
	const name = event.tool_name;
	if (typeof name !== "string") throw Error();
	if (onlySafeTool(name)) return {};
	const raw = event.tool_response;
	const text = outputText(raw);
	const tool = /^(Bash|exec_command|shell|shell_command|write_stdin)$/.test(name) ? "bash" : name;
	const [masked] = await maskToolTexts(tool, event.tool_input, [text], cwd, AbortSignal.timeout(8000));
	if (typeof raw === "string" && masked === raw) return {};
	return block(redacted + masked);
}

async function antigravity(event: Record<string, unknown>) {
	const cwd = await directory(event.cwd);
	const roots = Array.isArray(event.workspacePaths) ? event.workspacePaths : [];
	const paths = new Set([cwd, ...await Promise.all(roots.map(directory))]);
	const scopes = [...paths].filter(dir => !cwd.startsWith(dir + sep));
	if (!(await Promise.all(scopes.map(isOn))).some(Boolean)) return {};
	const call = event.toolCall;
	if (!isObject(call) || typeof call.name !== "string") throw Error();
	const args = isObject(call.args) ? call.args : {};
	const name = call.name === "call_mcp_tool" ? "mcp_" + args.ServerName + "_" + args.ToolName : call.name;
	if (!event.error && /^mcp_(safe_api|orca_safe)_safe_(api|mobile)$/.test(name.replaceAll("-", "_"))) return {};
	if (name === "run_command" && typeof args.CommandLine === "string" &&
		/\/ompsafe\.ts["']?\s+(?:on|off|status)\s*$/.test(args.CommandLine) && !event.error) {
		const target = await directory(args.Cwd ?? cwd);
		if (paths.has(target)) return { overwriteResult: await isOn(target) ? "ompsafe on" : "ompsafe off" };
	}
	return { overwriteResult: hidden };
}

async function run() {
	const [mode = "status", ...rest] = process.argv.slice(2);
	if (rest.length) throw Error();
	if (mode !== "codex" && mode !== "agy") return control(mode);
	process.env.PATH = dirname(process.execPath) + ":/usr/bin:/bin:/usr/sbin:/sbin";
	try {
		const event = JSON.parse(await Bun.stdin.text());
		if (!isObject(event) || (mode === "codex" ? event.hook_event_name : event.hookEventName) !== "PostToolUse") throw Error();
		console.log(JSON.stringify(await (mode === "codex" ? codex(event) : antigravity(event))));
	} catch {
		console.log(JSON.stringify(mode === "codex" ? block(hidden) : { overwriteResult: hidden }));
	}
}

run().catch(() => {
	console.error("ompsafe 操作失敗，請核對專案、設定權限和參數 on、off 或 status。");
	process.exitCode = 1;
});
