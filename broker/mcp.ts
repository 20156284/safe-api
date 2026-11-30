import type { Subprocess } from "bun";
import { SafeError } from "./errors";
import { readLines } from "./lines";
import { isObject } from "./mask";

const CALL_TIMEOUT_MS = 90_000;

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };

/** 原版 Mobile MCP 子程序：stderr 丟棄（它會把每次調用的原始結果打到 stderr），只在本進程內解析 stdout。 */
export class McpChild {
	#proc: Subprocess<"pipe", "pipe", "ignore">;
	#pending = new Map<number, Pending>();
	#nextId = 0;
	#ready: Promise<void>;

	constructor(command: string[], env: Record<string, string>) {
		this.#proc = Bun.spawn(command, { env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
		this.#pump();
		this.#ready = this.#request("initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "safe-mobile", version: "0.1.0" },
		}).then(() => this.#send({ jsonrpc: "2.0", method: "notifications/initialized" }));
	}

	/** 只回傳文本結果；MCP 報錯時丟固定錯誤碼，不帶原文。 */
	async call(name: string, args: Record<string, unknown>): Promise<string> {
		await this.#ready;
		const result = await this.#request("tools/call", { name, arguments: args });
		if (!isObject(result) || !Array.isArray(result.content)) throw new SafeError("MOBILE_PARSE_FAILED");
		if (result.isError) throw new SafeError("MOBILE_TOOL_FAILED");
		const text = result.content.find(block => isObject(block) && block.type === "text" && typeof block.text === "string");
		if (!isObject(text)) throw new SafeError("MOBILE_PARSE_FAILED");
		return text.text as string;
	}

	kill(): void {
		this.#proc.kill();
	}

	#send(message: object): void {
		this.#proc.stdin.write(`${JSON.stringify(message)}\n`);
		this.#proc.stdin.flush();
	}

	#request(method: string, params: object): Promise<unknown> {
		const id = ++this.#nextId;
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		const timer = setTimeout(() => {
			this.#pending.delete(id);
			reject(new SafeError("MOBILE_TIMEOUT"));
		}, CALL_TIMEOUT_MS);
		this.#pending.set(id, {
			resolve: value => {
				clearTimeout(timer);
				resolve(value);
			},
			reject: error => {
				clearTimeout(timer);
				reject(error);
			},
		});
		this.#send({ jsonrpc: "2.0", id, method, params });
		return promise;
	}

	async #pump(): Promise<void> {
		for await (const line of readLines(this.#proc.stdout)) this.#dispatch(line);
		for (const pending of this.#pending.values()) pending.reject(new SafeError("MOBILE_UNAVAILABLE"));
		this.#pending.clear();
	}

	#dispatch(line: string): void {
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		if (!isObject(message) || typeof message.id !== "number") return;
		const pending = this.#pending.get(message.id);
		if (!pending) return;
		this.#pending.delete(message.id);
		if ("error" in message) pending.reject(new SafeError("MOBILE_TOOL_FAILED"));
		else pending.resolve(message.result);
	}
}
