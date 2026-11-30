import { createHash, randomBytes } from "node:crypto";
import { SafeError } from "./errors";
import { isObject } from "./mask";

export interface RawElement {
	type: string;
	text?: string;
	label?: string;
	name?: string;
	value?: string;
	identifier?: string;
	rect: { x: number; y: number; width: number; height: number };
	focused?: boolean;
	selected?: boolean;
	checked?: boolean;
	enabled?: boolean;
}

export interface ScreenElement {
	id: string;
	role: string;
	x: number;
	y: number;
	w: number;
	h: number;
	/** 脫敏時只給字數 */
	chars?: number;
	text?: string;
	value?: string;
	key?: string;
	state?: string[];
}

export interface Screen {
	token: string;
	fingerprint: string;
	elements: ScreenElement[];
	centers: Map<string, { x: number; y: number }>;
}

const LIST_PREFIX = "Found these elements on screen: ";
// 平台控件類型 → 統一角色；iOS 的 TextView 可編輯，Android 的 TextView 是靜態文字
const IOS_ROLES: Record<string, string> = {
	Button: "button",
	// Flutter App 經 mobilecli 回報的語義類型不帶包名
	Text: "text",
	StaticText: "text",
	TextField: "input",
	SecureTextField: "input",
	SearchField: "input",
	TextView: "input",
	Cell: "cell",
	Image: "image",
	Icon: "icon",
	Switch: "switch",
	Toggle: "switch",
	Link: "link",
	Tab: "tab",
	TabBar: "tabbar",
	NavigationBar: "navbar",
	ScrollView: "scroll",
	Table: "list",
	CollectionView: "list",
};
const ANDROID_ROLES: Record<string, string> = {
	Button: "button",
	ImageButton: "button",
	TextView: "text",
	EditText: "input",
	ImageView: "image",
	Switch: "switch",
	CheckBox: "checkbox",
	RadioButton: "radio",
	RecyclerView: "list",
	ListView: "list",
	ScrollView: "scroll",
};
const CODE_NAME = /^[A-Za-z][A-Za-z0-9]{0,39}$/;
// 開發者寫的 accessibility ID：純 ASCII 代碼名，不含長數字串；與可見文字相同時視為文案，丟掉
const SAFE_KEY = /^[A-Za-z][A-Za-z0-9_.:/-]{0,79}$/;
const LONG_DIGITS = /\d{5,}/;

export function parseElements(output: string): RawElement[] {
	if (!output.startsWith(LIST_PREFIX)) throw new SafeError("MOBILE_PARSE_FAILED");
	let list: unknown;
	try {
		list = JSON.parse(output.slice(LIST_PREFIX.length));
	} catch {
		throw new SafeError("MOBILE_PARSE_FAILED");
	}
	if (!Array.isArray(list)) throw new SafeError("MOBILE_PARSE_FAILED");
	return list.map(toRaw);
}

function toRaw(item: unknown): RawElement {
	if (!isObject(item) || typeof item.type !== "string" || !isObject(item.coordinates)) throw new SafeError("MOBILE_PARSE_FAILED");
	const { x, y, width, height } = item.coordinates;
	if (![x, y, width, height].every(n => typeof n === "number" && Number.isFinite(n))) throw new SafeError("MOBILE_PARSE_FAILED");
	const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
	return {
		type: item.type,
		text: str(item.text),
		label: str(item.label),
		name: str(item.name),
		value: str(item.value),
		identifier: str(item.identifier),
		rect: { x: x as number, y: y as number, width: width as number, height: height as number },
		focused: item.focused === true,
		selected: item.selected === true,
		checked: item.checked === true,
		enabled: item.enabled !== false,
	};
}

/** 指紋含原文，只在本進程比對，不外傳。 */
export function fingerprint(app: string, elements: RawElement[]): string {
	return createHash("sha256").update(JSON.stringify([app, elements])).digest("hex");
}

export function buildScreen(app: string, raw: RawElement[], masked: boolean): Screen {
	const token = randomBytes(3).toString("hex");
	const centers = new Map<string, { x: number; y: number }>();
	const elements = raw
		.filter(el => el.rect.width > 0 && el.rect.height > 0)
		.map((el, i): ScreenElement => {
			const id = `${token}.${i + 1}`;
			centers.set(id, center(el));
			const shown = el.text ?? el.label ?? el.name;
			const elementRole = role(el.type);
			const state = [
				el.focused && "focused",
				el.selected && "selected",
				el.checked && "checked",
				!el.enabled && "disabled",
			].filter((s): s is string => typeof s === "string");
			return {
				id,
				role: elementRole,
				x: el.rect.x,
				y: el.rect.y,
				w: el.rect.width,
				h: el.rect.height,
				// 輸入框連字數都不給：Android EditText 的 text 就是用戶輸入
				...(masked
					? { chars: shown && elementRole !== "input" ? [...shown].length : undefined, key: safeKey(el) }
					: { text: shown, value: el.value, key: el.identifier }),
				...(state.length ? { state } : {}),
			};
		});
	return { token, fingerprint: fingerprint(app, raw), elements, centers };
}

function role(type: string): string {
	const short = type.slice(type.lastIndexOf(".") + 1);
	const mapped = (type.includes(".") ? ANDROID_ROLES : IOS_ROLES)[short];
	return mapped ?? (CODE_NAME.test(short) ? short : "other");
}

function safeKey(el: RawElement): string | undefined {
	const key = el.identifier;
	if (!key || !SAFE_KEY.test(key) || LONG_DIGITS.test(key)) return undefined;
	return [el.text, el.label, el.name, el.value].includes(key) ? undefined : key;
}

/** 別名步驟按配置裡的 accessibility ID 或文字在本機找元素，原文不出本進程。 */
export function findCenter(raw: RawElement[], target: { identifier: string } | { text: string }): { x: number; y: number } | undefined {
	const el = raw.find(e =>
		"identifier" in target ? e.identifier === target.identifier : [e.text, e.label, e.name].includes(target.text),
	);
	return el && center(el);
}

function center({ rect }: RawElement): { x: number; y: number } {
	return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
}
