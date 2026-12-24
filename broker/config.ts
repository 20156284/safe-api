import { homedir } from "node:os";
import { join } from "node:path";
import { SafeError } from "./errors";
import type { Stars } from "./fake";
import { compileFields, type FieldPlan, isObject, parseStars } from "./mask";

type QueryValue = string | number | boolean;

interface QuerySpec {
	type: "string" | "integer" | "number" | "boolean";
	enum?: QueryValue[];
	min?: number;
	max?: number;
	maxLength?: number;
	pattern?: string;
	required?: boolean;
	default?: QueryValue;
}

export interface Endpoint {
	name: string;
	description?: string;
	url: URL;
	headers: Record<string, string>;
	auth?: { header?: string; query?: string; prefix: string; secret: string };
	query: Record<string, QuerySpec>;
	timeoutMs: number;
	maxBytes: number;
	fields: FieldPlan;
	errorFields?: FieldPlan;
}

export interface Config {
	pseudonymKey: string;
	defaultStars: Stars;
	endpoints: Map<string, Endpoint>;
}

export const DEFAULT_CONFIG_PATH = join(homedir(), ".config", "safe-api", "config.json");

const QUERY_TYPES: Record<string, true> = { string: true, integer: true, number: true, boolean: true };
// 認證與追蹤類標頭只能由 auth 段注入，避免配置把憑證寫成明文 headers
const RESERVED_HEADERS = /^(authorization|cookie|proxy-authorization|x-api-key)$/i;

export async function loadConfig(path: string): Promise<Config> {
	const raw = await Bun.file(path)
		.json()
		.catch(() => {
			throw new SafeError("CONFIG_UNREADABLE", path);
		});
	if (!isObject(raw) || typeof raw.pseudonymKey !== "string" || !isObject(raw.endpoints)) {
		throw new SafeError("CONFIG_INVALID", "need pseudonymKey and endpoints");
	}
	const defaults = isObject(raw.defaults) ? raw.defaults : {};
	const defaultStars = parseStars(defaults.textStars, "defaults.textStars");
	const endpoints = new Map<string, Endpoint>();
	for (const [name, ep] of Object.entries(raw.endpoints)) {
		endpoints.set(name, parseEndpoint(name, ep, defaults, defaultStars));
	}
	return { pseudonymKey: raw.pseudonymKey, defaultStars, endpoints };
}

function parseEndpoint(name: string, ep: unknown, defaults: Record<string, unknown>, defaultStars: Stars): Endpoint {
	const where = `endpoints.${name}`;
	if (!/^[\w.-]+$/.test(name) || !isObject(ep)) throw new SafeError("CONFIG_INVALID", where);
	if ((ep.method ?? "GET") !== "GET") throw new SafeError("CONFIG_INVALID", `${where}: only GET is supported`);
	let url: URL;
	try {
		url = new URL(String(ep.url));
	} catch {
		throw new SafeError("CONFIG_INVALID", `${where}.url`);
	}
	if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw new SafeError("CONFIG_INVALID", `${where}.url`);

	const headers = isObject(ep.headers) ? ep.headers : {};
	for (const [key, value] of Object.entries(headers)) {
		if (typeof value !== "string" || RESERVED_HEADERS.test(key)) throw new SafeError("CONFIG_INVALID", `${where}.headers.${key}`);
	}

	let auth: Endpoint["auth"];
	if (ep.auth !== undefined) {
		const a = ep.auth;
		const ok =
			isObject(a) &&
			typeof a.secret === "string" &&
			(typeof a.header === "string") !== (typeof a.query === "string") &&
			(a.prefix === undefined || typeof a.prefix === "string");
		if (!ok) throw new SafeError("CONFIG_INVALID", `${where}.auth needs secret and exactly one of header/query`);
		auth = { header: a.header as string | undefined, query: a.query as string | undefined, prefix: (a.prefix as string) ?? "", secret: a.secret as string };
	}

	const query: Record<string, QuerySpec> = Object.create(null);
	for (const [key, spec] of Object.entries(isObject(ep.query) ? ep.query : {})) {
		if (!isObject(spec) || typeof spec.type !== "string" || !Object.hasOwn(QUERY_TYPES, spec.type)) throw new SafeError("CONFIG_INVALID", `${where}.query.${key}`);
		if (auth?.query === key) throw new SafeError("CONFIG_INVALID", `${where}.query.${key} collides with auth`);
		query[key] = spec as unknown as QuerySpec;
	}

	const endpointStars = ep.textStars === undefined ? defaultStars : parseStars(ep.textStars, `${where}.textStars`);
	return {
		name,
		description: typeof ep.description === "string" ? ep.description : undefined,
		url,
		headers: headers as Record<string, string>,
		auth,
		query,
		timeoutMs: positive(ep.timeoutMs ?? defaults.timeoutMs ?? 10_000, `${where}.timeoutMs`),
		maxBytes: positive(ep.maxBytes ?? defaults.maxBytes ?? 5_000_000, `${where}.maxBytes`),
		fields: compileFields(ep.fields, ep.unknownFields, endpointStars, `${where}.fields`),
		errorFields: ep.errorFields === undefined ? undefined : compileFields(ep.errorFields, ep.unknownFields, endpointStars, `${where}.errorFields`),
	};
}

/** 只放行配置裡聲明的查詢參數，逐個校驗型別與範圍。 */
export function buildQuery(ep: Endpoint, input: unknown): URLSearchParams {
	if (input !== undefined && !isObject(input)) throw new SafeError("QUERY_INVALID", "query must be an object");
	const given = (input ?? {}) as Record<string, unknown>;
	for (const key of Object.keys(given)) {
		if (!Object.hasOwn(ep.query, key)) throw new SafeError("QUERY_NOT_ALLOWED", key);
	}
	const params = new URLSearchParams();
	for (const [key, spec] of Object.entries(ep.query)) {
		const value = given[key] ?? spec.default;
		if (value === undefined) {
			if (spec.required) throw new SafeError("QUERY_REQUIRED", key);
			continue;
		}
		if (!queryValueOk(spec, value)) throw new SafeError("QUERY_INVALID", key);
		params.set(key, String(value));
	}
	return params;
}

function queryValueOk(spec: QuerySpec, value: unknown): boolean {
	if (spec.enum && !spec.enum.includes(value as QueryValue)) return false;
	switch (spec.type) {
		case "boolean":
			return typeof value === "boolean";
		case "integer":
		case "number": {
			if (typeof value !== "number" || !Number.isFinite(value)) return false;
			if (spec.type === "integer" && !Number.isInteger(value)) return false;
			return (spec.min === undefined || value >= spec.min) && (spec.max === undefined || value <= spec.max);
		}
		case "string":
			return (
				typeof value === "string" &&
				value.length <= (spec.maxLength ?? 200) &&
				(spec.pattern === undefined || new RegExp(`^(?:${spec.pattern})$`).test(value))
			);
	}
}

function positive(value: unknown, where: string): number {
	if (typeof value !== "number" || !(value > 0)) throw new SafeError("CONFIG_INVALID", where);
	return value;
}
