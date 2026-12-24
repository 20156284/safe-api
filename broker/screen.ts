import { createHash, randomBytes } from "node:crypto";
import { SafeError } from "./errors";
import { isObject } from "./mask";
import type { TapTarget } from "./mobile-config";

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
	chars?: number;
	key?: string;
	state?: string[];
}

export interface Screen {
	token: string;
	elements: ScreenElement[];
	/** 臨時 ID → 原始元素，含原文，只在本進程比對 */
	targets: Map<string, RawElement>;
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

/** MCP raw 只在本機解析。不要把原始節點或解析例外送入會話。 */
export function androidElements(output: string, appId: string): RawElement[] {
	let tree: unknown;
	try { tree = JSON.parse(output); } catch { throw new SafeError("UI_TREE_UNAVAILABLE"); }
	if (!isObject(tree) || !Array.isArray(tree.hierarchy) || !tree.hierarchy.length)
		throw new SafeError("UI_TREE_UNAVAILABLE");
	const results: RawElement[] = [];
	function visit(node: unknown) {
		if (!isObject(node) || node.visible === false) return;
		const input = node.editable === true || node.class === "android.widget.EditText";
		if (node.rect && (input || node.text || node.hint || node["content-desc"] || (node["resource-id"] && node["resource-id"] !== "android:id/content") || node.checkable || node.clickable)) {
			const el = toRaw({
				type: input ? "android.widget.EditText" : node.class,
				coordinates: node.rect, text: node.text, label: node["content-desc"],
				name: node.hint, identifier: node["resource-id"], focused: node.focused,
				checked: node.checked, selected: node.selected,
				enabled: input ? node.enabled === true && node.visible === true && node.editable !== false : node.enabled,
			});
			if (visible(el)) results.push(el);
		}
		if (Array.isArray(node.children)) node.children.forEach(visit);
	}
	// --full 也包含狀態列、鍵盤和別的應用。只選一個有本 App 證據的視窗。
	function ownsWindow(root: unknown) {
		if (!isObject(root) || root.visible === false) return false;
		const scan: unknown[] = [root];
		let app = false;
		let content = false;
		let foreign = false;
		while (scan.length) {
			const n = scan.pop();
			if (!isObject(n)) continue;
			const id = n["resource-id"];
			if (id === "android:id/content") content = true;
			if (typeof id === "string" && id.includes(":")) {
				if (id.startsWith(appId + ":")) app = true;
				else if (!id.startsWith("android:")) foreign = true;
			}
			if (Array.isArray(n.children)) for (const child of n.children) scan.push(child);
		}
		return app || (content && !foreign);
	}
	const windows = tree.hierarchy.filter(ownsWindow);
	if (windows.length !== 1) throw new SafeError("APP_WINDOW_UNCONFIRMED");
	visit(windows[0]);
	return results;
}

function visible(el: RawElement): boolean {
	const { x, y, width, height } = el.rect;
	return width > 0 && height > 0 && x + width / 2 >= 0 && y + height / 2 >= 0;
}

// 內容、位置或狀態改變都要重新選取，防止勾選後被反向點掉。
export function sameElement(a: RawElement, b: RawElement): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

export function buildScreen(raw: RawElement[]): Screen {
	const token = randomBytes(12).toString("hex");
	const targets = new Map<string, RawElement>();
	const keys = new Map<string, string>();
	for (const el of raw) {
		if (el.identifier && !keys.has(el.identifier)) keys.set(el.identifier, "k" + (keys.size + 1));
	}
	const elements = raw
		.filter(visible)
		.map((el, i): ScreenElement => {
			const id = `${token}.${i + 1}`;
			targets.set(id, el);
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
				chars: shown && elementRole !== "input" && elementRole !== "other" ? [...shown].length : undefined,
				key: el.identifier ? keys.get(el.identifier) : undefined,
				...(state.length ? { state } : {}),
			};
		});
	return { token, elements, targets };
}

function role(type: string): string {
	const short = type.slice(type.lastIndexOf(".") + 1);
	const mapped = (type.includes(".") ? ANDROID_ROLES : IOS_ROLES)[short];
	return typeof mapped === "string" ? mapped : "other";
}

/**
 * 別名步驟按配置裡的 accessibility ID 或文字在本機找元素，原文不出本進程。
 * 文字先整段比對，沒有再比對各行：Flutter 合併語義後標籤是「我的\n第 5 个标签，共 5 个」這樣多行。
 * 角色加序號按 screen 給出的順序數，和工人看到的一致；彈窗疊在頁面上，關閉鈕常是倒數第一個，用 -1。
 */
export function findTarget(raw: RawElement[], target: TapTarget): RawElement | undefined {
	const candidates = raw.filter(visible);
	let matches: RawElement[];
	if ("identifier" in target) {
		matches = candidates.filter(e => e.identifier === target.identifier);
	} else if ("role" in target) {
		// 舊別名可在本機以原生類型定位。未列入公開角色的字串仍不回傳。
		const el = candidates.filter(e => role(e.type) === target.role || e.type.split(".").at(-1) === target.role)
			.at(target.index > 0 ? target.index - 1 : target.index);
		matches = el ? [el] : [];
	} else {
		const texts = (e: RawElement) => [e.text, e.label, e.name];
		matches = candidates.filter(e => texts(e).includes(target.text));
		if (!matches.length) matches = candidates.filter(e => texts(e).some(t => t?.split("\n").includes(target.text)));
	}
	if (matches.length > 1) throw new SafeError("AMBIGUOUS_TARGET");
	if (matches[0] && !matches[0].enabled) throw new SafeError("DISABLED");
	return matches[0];
}

export function center({ rect }: RawElement): { x: number; y: number } {
	return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
}
