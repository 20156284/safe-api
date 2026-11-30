// 以 RPC 模式啟動 omp-safe（不調模型），讀取實際註冊的工具清單，超出白名單即失敗
import { join } from "node:path";

const allowed = new Set(process.argv[2].split(","));
// 佔位模型與金鑰只為讓 RPC 啟動，get_state 不會向模型發請求
const proc = Bun.spawn(
	[
		join(import.meta.dir, "omp-safe"),
		...["--mode", "rpc", "--no-session", "--model", "anthropic/claude-haiku-5-5", "--api-key", "audit-placeholder"],
		...process.argv.slice(3),
	],
	{ stdin: "pipe", stdout: "pipe", stderr: "ignore" },
);
// 等 MCP 等背景連線穩定後再取狀態
await Bun.sleep(5000);
proc.stdin.write(`${JSON.stringify({ id: "audit", type: "get_state" })}\n`);
await proc.stdin.flush();

let tools: string[] | undefined;
let buffer = "";
const decoder = new TextDecoder();
for await (const chunk of proc.stdout) {
	buffer += decoder.decode(chunk, { stream: true });
	const lines = buffer.split("\n");
	buffer = lines.pop() ?? "";
	const frame = lines.map(line => JSON.parse(line)).find(f => f.id === "audit" && f.type === "response");
	if (frame) {
		tools = (frame.data?.dumpTools ?? []).map((t: { name: string }) => t.name);
		break;
	}
}
proc.kill();

if (!tools) {
	process.stderr.write("audit: no get_state response\n");
	process.exit(1);
}
const extra = tools.filter(name => !allowed.has(name));
// 原版 Mobile MCP 的工具（mobile_*、mcp__*mobile*）不能與 safe_mobile 同時暴露
const rawMobile = tools.filter(name => name !== "safe_mobile" && /mobile/i.test(name));
const missing = ["safe_api", "safe_mobile"].filter(name => !tools.includes(name));
process.stdout.write(`tools (${tools.length}): ${tools.sort().join(", ")}\n`);
process.stdout.write(extra.length ? `FAIL unexpected: ${extra.join(", ")}\n` : "PASS only whitelisted tools are exposed\n");
process.stdout.write(rawMobile.length ? `FAIL raw Mobile MCP exposed: ${rawMobile.join(", ")}\n` : "PASS raw Mobile MCP not exposed\n");
process.stdout.write(missing.length ? `FAIL missing: ${missing.join(", ")}\n` : "PASS safe_api and safe_mobile are exposed\n");
process.exit(extra.length || rawMobile.length || missing.length ? 1 : 0);
