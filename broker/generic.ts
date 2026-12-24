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

const SECRET_KEY = /^(?:(?:user|full|real|display)[_-]?name|name|pass(?:word|wd|code)?|pin|otp|(?:access|refresh|id|auth|session|api|client|private|x-api)?[_-]?(?:token|secret|key)|authorization|cookie|session[_-]?id|phone|email)$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/;
// 只保留純字母的枚舉值（active、PENDING_REVIEW）；帶數字的可能是令牌或編號
const ENUM_RE = /^(?:[a-z]+(?:[_-][a-z]+)*|[A-Z]+(?:_[A-Z]+)*)$/;
// 純文本裡的 key="值"（如 Mobile MCP 預設輸出 text="…" label="…"），值按 JSON 字串整欄換假
const QUOTED_ATTR_RE = /(\b[\w-]+=)("(?:[^"\\\n]|\\.)*")/g;

export function maskPatterns(faker: Faker, text: string): string {
	const filtered = PATTERNS.reduce((out, [re, fn]) => out.replace(re, (match, ...groups) => fn(faker, match, ...(groups as string[]))), text);
	// 限定欄位字數，避免大型無換行輸出使正則反覆回溯。
	return filtered.replace(/(["']?)\b([\w-]{1,48})\1([ \t]*[:=][ \t]*)("(?:[^"\\\n]|\\.)*"|'[^'\n]*'|(?:Bearer[ \t]+)?[^\s,}\]]+)/gi,
		(match, quote: string, key: string, sep: string) => SECRET_KEY.test(key) && (quote || !/^(?:name|key)$/i.test(key))
			? quote + key + quote + sep + '"***"' : match);
}

/** 文本裡若含 JSON，就把 JSON 的值整欄換假；其餘部分把 key="值" 換假，再做格式識別。 */
export function maskStructured(faker: Faker, text: string, stars: Stars): string {
	const loose = (part: string) => maskPatterns(faker, maskAttributes(faker, part, stars));
	// 分別處理有前綴的回應、多行 JSON 和連續 JSON。敏感欄位不因解析失敗而原樣傳出。
	let out = "", from = 0, start = -1, depth = 0, quoted = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (quoted) {
			if (c === "\\") i++;
			else if (c === '"') quoted = false;
		} else if (c === "{" || c === "[") {
			if (depth++ === 0) start = i;
		} else if (depth && c === '"') {
			quoted = true;
		} else if (depth && (c === "}" || c === "]") && --depth === 0) {
			const block = text.slice(start, i + 1);
			let parsed: unknown;
			try { parsed = JSON.parse(block); }
			catch { continue; }
			out += loose(text.slice(from, start)) + JSON.stringify(maskJson(faker, parsed, stars), null, block.includes("\n") ? 2 : 0);
			from = i + 1;
		}
	}
	return out + loose(text.slice(from));
}

function maskAttributes(faker: Faker, text: string, stars: Stars): string {
	return text.replace(QUOTED_ATTR_RE, (_m, head: string, quoted: string) => {
		let value: unknown;
		try {
			value = JSON.parse(quoted);
		} catch {
			return head + JSON.stringify(faker.text(quoted.slice(1, -1), stars));
		}
		return head + JSON.stringify(SECRET_KEY.test(head.slice(0,-1)) ? "***" : maskJson(faker, value, stars));
	});
}

function maskJson(faker: Faker, value: unknown, stars: Stars): unknown {
	if (Array.isArray(value)) return value.map(item => maskJson(faker, item, stars));
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [maskPatterns(faker, k), SECRET_KEY.test(k) ? "***" : maskJson(faker, v, stars)]));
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
