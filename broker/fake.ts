import { createHmac } from "node:crypto";

// 千字文用字：明顯是假字，不會拼出真實人名或句子
const HAN_POOL = Array.from(
	"天地玄黃宇宙洪荒日月盈昃辰宿列張寒來暑往秋收冬藏閏餘成歲律呂調陽雲騰致雨露結為霜金生麗水玉出崑岡劍號巨闕珠稱夜光果珍李柰菜重芥薑海鹹河淡鱗潛羽翔龍師火帝鳥官人皇始制文字乃服衣裳推位讓國",
);
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const UPPER = LOWER.toUpperCase();
const DIGITS = "0123456789";
const HEX = "0123456789abcdef";

export type Stars = number | [number, number] | undefined;

/** 由 HMAC 計數器模式產生的確定性位元組流。 */
class Stream {
	#key: Buffer;
	#label: string;
	#counter = 0;
	#buf = Buffer.alloc(0);
	#pos = 0;

	constructor(key: Buffer, label: string) {
		this.#key = key;
		this.#label = label;
	}

	next(n: number): number {
		if (this.#pos >= this.#buf.length) {
			this.#buf = createHmac("sha256", this.#key).update(`${this.#label}\u0000${this.#counter++}`).digest();
			this.#pos = 0;
		}
		return this.#buf[this.#pos++] % n;
	}

	pick(alphabet: string | string[]): string {
		return alphabet[this.next(alphabet.length)];
	}
}

export class Faker {
	#key: Buffer;

	constructor(key: Buffer) {
		this.#key = key;
	}

	/** 同一命名空間內是雙射：真 ID 一一對應假 ID，關聯不會撞號。 */
	id(ns: string, value: number | string): number | string {
		if (typeof value === "number") return this.#intId(ns, value);
		if (/^\d+$/.test(value)) {
			const size = 10n ** BigInt(value.length);
			return this.#permute(`id:${ns}:d${value.length}`, BigInt(value), size).toString().padStart(value.length, "0");
		}
		const hex = value.length >= 8 && /^[0-9a-fA-F-]+$/.test(value);
		const stream = new Stream(this.#key, `id:${ns}:s:${value}`);
		return Array.from(value, ch => {
			if (hex && /[0-9a-fA-F]/.test(ch)) {
				const out = stream.pick(HEX);
				return ch === ch.toUpperCase() ? out.toUpperCase() : out;
			}
			if (/\d/.test(ch)) return stream.pick(DIGITS);
			if (/[a-z]/.test(ch)) return stream.pick(LOWER);
			if (/[A-Z]/.test(ch)) return stream.pick(UPPER);
			return /[-._:]/.test(ch) ? ch : stream.pick(HAN_POOL);
		}).join("");
	}

	/** 整欄換成假字：保留長度、空白與換行，再按 stars 打星。 */
	text(value: string, stars: Stars): string {
		const stream = new Stream(this.#key, `text:${value}`);
		const chars = Array.from(value, ch => {
			if (/\s/.test(ch)) return ch;
			if (/[a-z]/.test(ch)) return stream.pick(LOWER);
			if (/[A-Z]/.test(ch)) return stream.pick(UPPER);
			if (/\d/.test(ch)) return stream.pick(DIGITS);
			if (/[\x21-\x7e]|\p{P}/u.test(ch)) return ch;
			return stream.pick(HAN_POOL);
		});
		return stars === undefined ? chars.join("") : applyStars(chars, stars, stream);
	}

	#intId(ns: string, value: number): number {
		const sign = value < 0 ? -1n : 1n;
		const abs = sign < 0n ? -BigInt(value) : BigInt(value);
		const digits = abs.toString().length;
		const lo = digits === 1 ? 0n : 10n ** BigInt(digits - 1);
		const max = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
		const hi = 10n ** BigInt(digits) < max ? 10n ** BigInt(digits) : max;
		return Number(sign * (lo + this.#permute(`id:${ns}:n${digits}`, abs - lo, hi - lo)));
	}

	/** Feistel 置換 + 循環行走，把 [0, size) 雙射到自身。 */
	#permute(label: string, x: bigint, size: bigint): bigint {
		if (size <= 1n) return x;
		const m = sqrtCeil(size);
		let y = x;
		do {
			let left = y / m;
			let right = y % m;
			for (let round = 0; round < 6; round++) {
				const f = BigInt(`0x${createHmac("sha256", this.#key).update(`${label}\u0000${round}\u0000${right}`).digest("hex").slice(0, 24)}`);
				[left, right] = [right, (left + f) % m];
			}
			y = left * m + right;
		} while (y >= size);
		return y;
	}
}

function applyStars(chars: string[], stars: number | [number, number], stream: Stream): string {
	const [min, max] = typeof stars === "number" ? [stars, stars] : stars;
	const gap = () => min + stream.next(max - min + 1);
	let next = gap();
	let seen = 0;
	return chars
		.map(ch => {
			if (/\s/.test(ch)) return ch;
			if (++seen < next) return ch;
			next = seen + gap();
			return "*";
		})
		.join("");
}

function sqrtCeil(n: bigint): bigint {
	let x = BigInt(Math.ceil(Math.sqrt(Number(n))));
	while (x * x < n) x++;
	while (x > 1n && (x - 1n) * (x - 1n) >= n) x--;
	return x;
}
