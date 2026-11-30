import type { Faker, Stars } from "./fake";

// 任意工具輸出的兜底脫敏：沒有欄位配置，只能按格式識別；順序有意義，先長後短
const PATTERNS: [RegExp, (faker: Faker, match: string, ...groups: string[]) => string][] = [
	[
		/^(\s*(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*[:=]\s*)(.+)$/gim,
		(faker, _m, head, value) => head + faker.text(value, undefined),
	],
	[/\bBearer\s+[\w.~+/=-]{8,}/g, (faker, m) => `Bearer ${faker.text(m.slice(7), undefined)}`],
	[/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, (faker, m) => faker.text(m, undefined)],
	[/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, (faker, m) => faker.text(m, undefined)],
	[/(?<!\d)\d{17}[\dXx](?!\d)/g, (faker, m) => `${faker.id("idcard", m.slice(0, 17))}${m.slice(17)}`],
	[/(?<!\d)\d{13,19}(?!\d)/g, (faker, m) => (luhn(m) ? String(faker.id("card", m)) : m)],
	[/(?<!\d)1[3-9]\d{9}(?!\d)/g, (faker, m) => String(faker.id("phone", m))],
];

const DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/;
// 只保留純字母的枚舉值（active、PENDING_REVIEW）；帶數字的可能是令牌或編號
const ENUM_RE = /^(?:[a-z]+(?:[_-][a-z]+)*|[A-Z]+(?:_[A-Z]+)*)$/;
// 純文本裡的 key="值"（如 Mobile MCP 預設輸出 text="…" label="…"），值按 JSON 字串整欄換假
const QUOTED_ATTR_RE = /(\b[\w-]+=)("(?:[^"\\\n]|\\.)*")/g;

export function maskPatterns(faker: Faker, text: string): string {
	return PATTERNS.reduce((out, [re, fn]) => out.replace(re, (match, ...groups) => fn(faker, match, ...(groups as string[]))), text);
}

/** 文本裡若含 JSON，就把 JSON 的值整欄換假；其餘部分把 key="值" 換假，再做格式識別。 */
export function maskStructured(faker: Faker, text: string, stars: Stars): string {
	const loose = (part: string) => maskPatterns(faker, maskAttributes(faker, part, stars));
	const start = text.search(/[[{]/);
	const end = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
	if (start < 0 || end <= start) return loose(text);
	let parsed: unknown;
	try {
		parsed = JSON.parse(text.slice(start, end + 1));
	} catch {
		return loose(text);
	}
	const json = text.slice(start, end + 1).includes("\n")
		? JSON.stringify(maskJson(faker, parsed, stars), null, 2)
		: JSON.stringify(maskJson(faker, parsed, stars));
	return loose(text.slice(0, start)) + json + loose(text.slice(end + 1));
}

function maskAttributes(faker: Faker, text: string, stars: Stars): string {
	return text.replace(QUOTED_ATTR_RE, (_m, head: string, quoted: string) => {
		let value: unknown;
		try {
			value = JSON.parse(quoted);
		} catch {
			return head + JSON.stringify(faker.text(quoted.slice(1, -1), stars));
		}
		return head + JSON.stringify(maskJson(faker, value, stars));
	});
}

function maskJson(faker: Faker, value: unknown, stars: Stars): unknown {
	if (Array.isArray(value)) return value.map(item => maskJson(faker, item, stars));
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [maskPatterns(faker, k), maskJson(faker, v, stars)]));
	}
	if (typeof value === "number") return Number.isSafeInteger(value) && Math.abs(value) >= 10_000 ? faker.id("auto", value) : value;
	if (typeof value !== "string" || value === "" || DATE_RE.test(value)) return value;
	if (value.length <= 32 && ENUM_RE.test(value)) return value;
	if (/^\d{4,}$/.test(value)) return faker.id("auto", value);
	return faker.text(value, stars);
}

function luhn(digits: string): boolean {
	let sum = 0;
	for (let i = 0; i < digits.length; i++) {
		let d = Number(digits[digits.length - 1 - i]);
		if (i % 2 === 1) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
		sum += d;
	}
	return sum % 10 === 0;
}
