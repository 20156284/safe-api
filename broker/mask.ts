import { SafeError } from "./errors";
import type { Faker, Stars } from "./fake";

type Primitive = string | number | boolean | null;

type Rule =
	| { kind: "keep"; enum?: Primitive[] }
	| { kind: "id"; ns: string }
	| { kind: "text"; stars: Stars }
	| { kind: "drop" };

export interface FieldPlan {
	rules: Map<string, Rule>;
	containers: Set<string>;
	unknownFields: "drop" | "error";
}

const PATH_RE = /^(?:[^.[\]]+|\[\])(?:\.[^.[\]]+|\[\])*$/;
const TOKEN_RE = /\[\]|\.?[^.[\]]+/g;

export function compileFields(
	fields: unknown,
	unknownFields: unknown,
	defaultStars: Stars,
	where: string,
): FieldPlan {
	if (!isObject(fields) || Object.keys(fields).length === 0) throw new SafeError("CONFIG_INVALID", `${where} needs fields`);
	if (unknownFields !== undefined && unknownFields !== "drop" && unknownFields !== "error") {
		throw new SafeError("CONFIG_INVALID", `${where}.unknownFields must be drop or error`);
	}
	const rules = new Map<string, Rule>();
	const containers = new Set<string>();
	for (const [path, raw] of Object.entries(fields)) {
		if (!PATH_RE.test(path)) throw new SafeError("CONFIG_INVALID", `${where} bad path ${path}`);
		const rule = parseRule(raw, defaultStars, `${where}.${path}`);
		if (rule.kind === "drop" && path.endsWith("[]")) throw new SafeError("CONFIG_INVALID", `${where} cannot drop array items: ${path}`);
		rules.set(path, rule);
		let prefix = "";
		for (const token of path.match(TOKEN_RE)!.slice(0, -1)) {
			prefix += token;
			containers.add(prefix);
		}
	}
	for (const path of rules.keys()) {
		if (containers.has(path)) throw new SafeError("CONFIG_INVALID", `${where} ${path} is both a field and a container`);
	}
	return { rules, containers, unknownFields: unknownFields ?? "drop" };
}

function parseRule(raw: unknown, defaultStars: Stars, where: string): Rule {
	if (raw === "keep" || raw === "drop") return { kind: raw };
	if (raw === "text") return { kind: "text", stars: defaultStars };
	if (typeof raw === "string" && /^id:[\w.-]+$/.test(raw)) return { kind: "id", ns: raw.slice(3) };
	if (isObject(raw)) {
		if (raw.type === "keep" && Array.isArray(raw.enum)) return { kind: "keep", enum: raw.enum as Primitive[] };
		if (raw.type === "id" && typeof raw.ns === "string" && raw.ns) return { kind: "id", ns: raw.ns };
		if (raw.type === "text") return { kind: "text", stars: raw.stars === undefined ? defaultStars : parseStars(raw.stars, where) };
	}
	throw new SafeError("CONFIG_INVALID", `${where}: unknown rule`);
}

export function parseStars(raw: unknown, where: string): Stars {
	if (raw === undefined || raw === null) return undefined;
	const valid = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 2;
	if (valid(raw)) return raw;
	if (Array.isArray(raw) && raw.length === 2 && valid(raw[0]) && valid(raw[1]) && raw[0] <= raw[1]) return [raw[0], raw[1]];
	throw new SafeError("CONFIG_INVALID", `${where}: stars must be an integer >= 2 or [min, max]`);
}

/** 只輸出配置過的欄位；未知欄位按策略丟棄或報錯，任何型別不符一律失敗。 */
export function applyPlan(plan: FieldPlan, faker: Faker, body: unknown): { data: unknown; dropped: number } {
	let dropped = 0;

	const visit = (value: unknown, path: string): unknown => {
		const rule = plan.rules.get(path);
		if (rule) return applyRule(rule, faker, value, path);
		if (value === null) return null;
		if (Array.isArray(value)) {
			const itemPath = `${path}[]`;
			if (!plan.rules.has(itemPath) && !plan.containers.has(itemPath)) throw new SafeError("MASK_TYPE", path || "<root>");
			return value.map(item => visit(item, itemPath));
		}
		if (!isObject(value)) throw new SafeError("MASK_TYPE", path || "<root>");
		const out: Record<string, unknown> = Object.create(null);
		for (const [key, child] of Object.entries(value)) {
			if (!key || /[.\[\]]/.test(key)) {
				if (plan.unknownFields === "error") throw new SafeError("MASK_UNKNOWN_FIELD");
				dropped++;
				continue;
			}
			const childPath = path ? `${path}.${key}` : key;
			const childRule = plan.rules.get(childPath);
			if (childRule?.kind === "drop") continue;
			if (childRule || plan.containers.has(childPath)) {
				out[key] = visit(child, childPath);
				continue;
			}
			if (plan.unknownFields === "error") throw new SafeError("MASK_UNKNOWN_FIELD", `under ${path || "<root>"}`);
			dropped++;
		}
		return out;
	};

	return { data: visit(body, ""), dropped };
}

function applyRule(rule: Rule, faker: Faker, value: unknown, path: string): unknown {
	if (value === null) return null;
	switch (rule.kind) {
		case "keep":
			if (typeof value === "object") throw new SafeError("MASK_TYPE", path);
			if (rule.enum && !rule.enum.includes(value as Primitive)) throw new SafeError("MASK_ENUM", path);
			return value;
		case "id":
			if (typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value))) return faker.id(rule.ns, value);
			throw new SafeError("MASK_TYPE", path);
		case "text":
			if (typeof value === "string") return faker.text(value, rule.stars);
			throw new SafeError("MASK_TYPE", path);
		case "drop":
			return undefined;
	}
}

export function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
