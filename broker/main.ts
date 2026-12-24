#!/usr/bin/env bun
// 獨立進程：讀 stdin 一條請求，調真實接口或脫敏一批工具輸出，stdout 只寫一行脫敏後的 JSON
import { buildQuery, type Config, DEFAULT_CONFIG_PATH, type Endpoint, loadConfig } from "./config";
import { SafeError } from "./errors";
import { Faker } from "./fake";
import { maskPatterns, maskStructured } from "./generic";
import { applyPlan, isObject } from "./mask";
import { resolveSecret } from "./secrets";

type Reply =
	| { ok: true; endpoints: unknown[] }
	| { ok: true; texts: string[] }
	| { ok: true; endpoint: string; status: number; dropped: number; data?: unknown; error?: string }
	| { ok: false; error: string };

async function handle(request: unknown): Promise<Reply> {
	if (!isObject(request)) throw new SafeError("REQUEST_INVALID");
	const config = await loadConfig(process.env.SAFE_API_CONFIG || DEFAULT_CONFIG_PATH);
	if (request.op === "list") {
		return {
			ok: true,
			endpoints: [...config.endpoints.values()].map(ep => ({
				name: ep.name, description: ep.description,
				query: Object.fromEntries(Object.entries(ep.query).map(([key, spec]) =>
					[key, { type: spec.type, required: spec.required === true }])),
			})),
		};
	}
	if (request.op === "mask") {
		const { texts, structured } = request;
		if (!Array.isArray(texts) || !texts.every(t => typeof t === "string")) throw new SafeError("REQUEST_INVALID");
		const faker = new Faker(Buffer.from(await resolveSecret(config.pseudonymKey)));
		return {
			ok: true,
			texts: texts.map(text => (structured ? maskStructured(faker, text, config.defaultStars) : maskPatterns(faker, text))),
		};
	}
	if (request.op !== "call" || typeof request.endpoint !== "string") throw new SafeError("REQUEST_INVALID");
	const ep = config.endpoints.get(request.endpoint);
	if (!ep) throw new SafeError("ENDPOINT_NOT_CONFIGURED", request.endpoint);
	return call(config, ep, buildQuery(ep, request.query));
}

async function call(config: Config, ep: Endpoint, params: URLSearchParams): Promise<Reply> {
	const faker = new Faker(Buffer.from(await resolveSecret(config.pseudonymKey)));
	const url = new URL(ep.url);
	for (const [key, value] of params) url.searchParams.set(key, value);
	const headers: Record<string, string> = { Accept: "application/json", ...ep.headers };
	if (ep.auth) {
		const credential = ep.auth.prefix + (await resolveSecret(ep.auth.secret));
		if (ep.auth.header) headers[ep.auth.header] = credential;
		else url.searchParams.set(ep.auth.query!, credential);
	}

	const signal = AbortSignal.timeout(ep.timeoutMs);
	let response: Response;
	let text: string;
	try {
		response = await fetch(url, { method: "GET", headers, redirect: "manual", signal });
		text = await readLimited(response, ep.maxBytes);
	} catch (error) {
		if (error instanceof SafeError) throw error;
		throw new SafeError(signal.aborted ? "UPSTREAM_TIMEOUT" : "UPSTREAM_UNREACHABLE", ep.name);
	}
	if (response.status >= 300 && response.status < 400) throw new SafeError("UPSTREAM_REDIRECT", ep.name);

	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		if (response.ok) throw new SafeError("UPSTREAM_NOT_JSON", ep.name);
	}
	const base = { ok: true as const, endpoint: ep.name, status: response.status };
	if (response.ok) return { ...base, ...applyPlan(ep.fields, faker, body) };
	if (ep.errorFields && body !== undefined) return { ...base, ...applyPlan(ep.errorFields, faker, body), error: "UPSTREAM_HTTP_ERROR" };
	return { ...base, dropped: 0, error: "UPSTREAM_HTTP_ERROR" };
}

async function readLimited(response: Response, maxBytes: number): Promise<string> {
	if (Number(response.headers.get("content-length") ?? 0) > maxBytes) throw new SafeError("UPSTREAM_TOO_LARGE");
	const chunks: Uint8Array[] = [];
	let total = 0;
	for await (const chunk of response.body ?? []) {
		total += chunk.byteLength;
		if (total > maxBytes) throw new SafeError("UPSTREAM_TOO_LARGE");
		chunks.push(chunk);
	}
	return new TextDecoder().decode(Buffer.concat(chunks));
}

let reply: Reply;
try {
	reply = await handle(JSON.parse(await Bun.stdin.text()));
} catch (error) {
	// 非 SafeError 的訊息可能夾帶上游原文（如 JSON 解析片段），一律只回固定代碼
	reply = { ok: false, error: error instanceof SafeError ? error.code : "INTERNAL" };
}
process.stdout.write(`${JSON.stringify(reply)}\n`);
