#!/usr/bin/env bun
// safe_mobile 常駐進程：stdin 每行一條請求，原版 Mobile MCP 作為子程序；stdout 每行只寫過濾後的結果
import { requireDeviceStatusWorkspace, workspace } from "./workspace";
import { hasIphone, releaseIphone } from "./ios";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { constants, mkdirSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { SafeError } from "./errors";
import { readLines } from "./lines";
import { McpChild } from "./mcp";
import { type Alias, DEFAULT_MOBILE_CONFIG_PATH, isDirection, loadMobileConfig, type MobileApp, type MobileConfig } from "./mobile-config";
import { isObject } from "./mask";
import { buildScreen, androidElements, center, findTarget, fingerprint, parseElements, type RawElement, type Screen, sameElement } from "./screen";

const MCP_ENTRY = join(import.meta.dir, "..", "node_modules", "@mobilenext", "mobile-mcp", "lib", "index.js");
// mobilecli 的背景服務全機共用，會一直記住啟動時的暫存目錄；專案的 .tmp 收尾會被清掉，不能交給它
const MOBILE_TMP = join(process.env.HOME ?? "", ".config", "safe-api", "mobile-tmp");
const FOREGROUND = /\(([A-Za-z0-9_.-]+)\)(?:, activity: [^\n]*)?$/;
const SIMULATOR_TYPES: Record<string, true> = { simulator: true, emulator: true };
const SETTLE_ATTEMPTS = 5;
const SETTLE_GAP_MS = 300;

let child: McpChild | undefined;
let current: { app: MobileApp; screen: Screen } | undefined;

function mcp(): McpChild {
	if (child?.alive) return child;
	const node = Bun.which("node");
	if (!node) throw new SafeError("MOBILE_UNAVAILABLE");
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: process.env.HOME ?? "",
		MOBILEMCP_DISABLE_TELEMETRY: "1",
	};
	if (process.env.ANDROID_HOME) env.ANDROID_HOME = process.env.ANDROID_HOME;
	mkdirSync(MOBILE_TMP, { recursive: true });
	for (const k of ["TMPDIR","TMP","TEMP"]) env[k] = MOBILE_TMP;
	child = new McpChild([node, MCP_ENTRY], env);
	return child;
}

const aliasSalt = crypto.randomUUID();
let lastKey: string | undefined;
async function assertLease() {
	if (lastKey && (await workspace("check", undefined))?.key !== lastKey) throw new SafeError("LEASE_CHANGED");
}

const PHONE_STATES = new Set(["ready", "offline", "unauthorized", "not_connected", "unavailable", "ambiguous", "unbound", "unverified"]);

// 只讀 USB/ADB 授權狀態。絕不把真機送進 MCP，亦不轉發探測器的原文或錯誤。
async function deviceStatus() {
	await requireDeviceStatusWorkspace();
	try {
		const { stdout } = await promisify(execFile)("/usr/bin/python3",
			["-I", "-B", join(import.meta.dir, "device_probe.py"), "--status"],
			{ timeout: 15_000, maxBuffer: 1024 });
		const data: unknown = JSON.parse(stdout);
		if (isObject(data) && Object.keys(data).length === 2 && Object.hasOwn(data, "5T") && Object.hasOwn(data, "8T")) {
			const five = data["5T"], eight = data["8T"];
			if (typeof five === "string" && PHONE_STATES.has(five) && typeof eight === "string" && PHONE_STATES.has(eight))
				return { phones: { "5T": five, "8T": eight } };
		}
	} catch { /* 固定錯誤碼，stderr 或解析錯誤可能含裝置資訊。 */ }
	throw new SafeError("DEVICE_STATUS_UNAVAILABLE");
}

async function handle(request: Record<string, unknown>): Promise<Record<string, unknown>> {
	if (request.op === "deviceStatus") {
		if (Object.keys(request).some(key => key !== "op" && key !== "seq")) throw new SafeError("REQUEST_INVALID");
		return deviceStatus();
	}
	if (request.op === "iosRelease") {
		if (!hasIphone()) throw new SafeError("NO_IOS_LEASE");
		current = undefined;
		child?.kill();
		await releaseIphone();
		lastKey = undefined;
		return { released: true };
	}
	if (!hasIphone() && (request.op === "openLocal" || request.op === "rotate"))
		throw new SafeError("NO_IOS_LEASE");
	const binding = await workspace(request.op, request.repo);
	if (request.op === "iosClaim" && !hasIphone()) throw new SafeError("WORKSPACE_NOT_CONFIGURED");
	if (hasIphone() && (!binding || !["iosClaim","list","openLocal","rotate","screen","tap","swipe","launch"].includes(String(request.op))))
		throw new SafeError("REQUEST_INVALID");
	if (!["tap","doubleTap","longPress"].includes(String(request.op)) || binding?.key !== lastKey) current = undefined;
	lastKey = binding?.key;
	const config = binding?.config ?? await loadMobileConfig(process.env.SAFE_MOBILE_CONFIG || DEFAULT_MOBILE_CONFIG_PATH);
	const aliases = [...config.aliases.values()];
	const aliasId = (a: Alias) => "a" + new Bun.CryptoHasher("sha256").update(JSON.stringify([aliasSalt, binding?.status.repo, a])).digest("hex").slice(0,24);
	switch (request.op) {
		case "iosClaim":
		case "list":
			return {
				apps: [...config.apps.keys()],
				...binding?.status,
				aliases: aliases.map(a => ({name:aliasId(a), app:a.app, label:binding?.labels?.includes(a.name) ? a.name : undefined})),
			};
		case "openLocal": {
			if (typeof request.url !== "string" || !/^http:\/\/(127\.0\.0\.1|localhost):\d{4,5}(?:\/[^\s\\]*)?$/.test(request.url))
				throw new SafeError("LOCAL_URL_REQUIRED");
			const url = URL.parse(request.url);
			if (!url || Number(url.port) < 1024) throw new SafeError("LOCAL_URL_REQUIRED");
			const app = await appFor(config, "Safari");
			await assertLease();
			await mcp().call("mobile_open_url", { device: app.device, url: url.href });
			// 首次開啟時 SpringBoard 可能尚未切到 Safari。只確認前景，不重送網址。
			await requireForeground(app, true);
			return { opened: app.name };
		}
		case "rotate": {
			const orientation = request.orientation;
			if (orientation !== "portrait" && orientation !== "landscape") throw new SafeError("REQUEST_INVALID");
			const app = await appFor(config, "Safari");
			await requireForeground(app);
			await mcp().call("mobile_set_orientation", { device: app.device, orientation });
			await requireForeground(app);
			const result = await mcp().call("mobile_get_orientation", { device: app.device });
			if (result.trim().toLowerCase() !== "current device orientation is " + orientation)
				throw new SafeError("ORIENTATION_NOT_CONFIRMED");
			return { orientation };
		}
		case "launch": {
			const app = await appFor(config, request.app);
			await launch(app);
			return { launched: app.name };
		}
		case "screen": {
			const app = await appFor(config, request.app);
			await requireForeground(app);
			const screen = buildScreen(await settledElements(app));
			await requireForeground(app);
			current = { app, screen };
			return { app: app.name, elements: screen.elements };
		}
		case "doubleTap":
		case "longPress":
		case "tap":
			return tap(request.id,request.op);
		case "back":
		case "type": {
			const app = await appFor(config, request.app);
			await requireForeground(app);
			current = undefined;
			if (request.op === "back") {
				await mcp().call("mobile_press_button", {device:app.device,button:"BACK"});
				return {back:true};
			}
			if (typeof request.inputRef !== "string" || !binding || !binding.status.repo || request.app !== "App") throw new SafeError("INPUT_NOT_CONFIGURED");
			if (!binding.inputKey) throw new SafeError("INPUT_NOT_CONFIGURED");
			const inputs = await localInputs(join(binding.directory, "inputs", binding.inputKey + ".json"));
			const text = inputs && Object.hasOwn(inputs,request.inputRef) ? inputs[request.inputRef] : undefined;
			if (typeof text !== "string" || !text || /[\x00-\x1f\x7f]/.test(text)) throw new SafeError("INPUT_NOT_CONFIGURED");
			await confirmInput(app);
			await requireForeground(app);
			await mcp().call("mobile_type_keys", {device:app.device,text,submit:false});
			return {typed:true};
		}
		case "swipe": {
			const app = await appFor(config, request.app);
			if (!isDirection(request.direction)) throw new SafeError("REQUEST_INVALID");
			await requireForeground(app);
			current = undefined;
			await mcp().call("mobile_swipe_on_screen", { device: app.device, direction: request.direction });
			return { swiped: request.direction };
		}
		case "alias": {
			const alias = typeof request.alias === "string" ? aliases.find(a => aliasId(a) === request.alias) : undefined;
			if (!alias) throw new SafeError("ALIAS_NOT_CONFIGURED");
			return runAlias(config, {...alias, name: String(request.alias)});
		}
		default:
			throw new SafeError("REQUEST_INVALID");
	}
}

/** 每次都重查裝置：模擬器可能中途關掉；按配置順序取第一台在線的，配到實機一律拒絕。 */
async function verifyEmulator(device: string) {
	const lease = await workspace("check", undefined);
	if (!lease?.status.serial || lease.key !== lastKey) throw new SafeError("LEASE_CHANGED");
	if (hasIphone()) {
		if (lease.status.serial !== device) throw new SafeError("DEVICE_MISMATCH");
		return;
	}
	const sdk = process.env.ANDROID_HOME || join(process.env.HOME ?? "", "Library/Android/sdk");
	const { stdout } = await promisify(execFile)(join(sdk, "platform-tools/adb"),
		["-s", lease.status.serial, "emu", "avd", "name"], { timeout: 5000, maxBuffer: 4096 })
		.catch(() => { throw new SafeError("DEVICE_UNAVAILABLE"); });
	if (stdout.split(/\r?\n/)[0].trim() !== device) throw new SafeError("DEVICE_MISMATCH");
}

async function appFor(config: MobileConfig, name: unknown): Promise<MobileApp> {
	const app = typeof name === "string" ? config.apps.get(name) : undefined;
	if (!app) throw new SafeError("APP_NOT_CONFIGURED");
	if (!lastKey && app.targets.some(t => /^(pool_\d+|emulator-57\d\d)$/.test(t.device))) throw new SafeError("MANAGED_DEVICE_REQUIRES_LEASE");
	let listed: unknown;
	try {
		listed = JSON.parse(await mcp().call("mobile_list_available_devices", {}));
	} catch (error) {
		throw error instanceof SafeError ? error : new SafeError("MOBILE_PARSE_FAILED");
	}
	const devices = isObject(listed) && Array.isArray(listed.devices) ? listed.devices : [];
	for (const target of app.targets) {
		const matches = devices.filter(d => isObject(d) && d.id === target.device);
		if (matches.length > 1) throw new SafeError("AMBIGUOUS_DEVICE");
		const device = matches[0];
		if (!isObject(device) || device.state !== "online") continue;
		if (typeof device.type !== "string" || !Object.hasOwn(SIMULATOR_TYPES,device.type)) throw new SafeError("DEVICE_NOT_SIMULATOR");
		if (lastKey && (hasIphone()
			? device.type !== "simulator" || device.platform !== "ios"
			: device.type !== "emulator" || device.platform !== "android")) throw new SafeError("DEVICE_NOT_SIMULATOR");
		if (lastKey) await verifyEmulator(target.device);
		return { name: app.name, ...target };
	}
	throw new SafeError("DEVICE_UNAVAILABLE");
}

async function localInputs(path: string): Promise<Record<string, unknown> | undefined> {
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
	if (!file) return;
	try {
		const meta = await file.stat();
		if (!meta.isFile() || meta.uid !== process.getuid?.() || (meta.mode & 0o077) || meta.size > 65536)
			throw new SafeError("INPUT_FILE_UNSAFE");
		const values: unknown = JSON.parse(await file.readFile("utf8"));
		if (isObject(values)) return values;
	} finally {
		await file.close();
	}
}

// 同一個 MCP、同一台已領用的模擬器。Android 的精簡清單可能略去空白輸入框。
async function confirmInput(app: MobileApp) {
	const fields = (await fullAndroid(app)).filter(el => el.focused && el.type === "android.widget.EditText");
	if (fields.length !== 1 || !fields[0].enabled) throw new SafeError("NO_FOCUSED_INPUT");
}

async function fullAndroid(app: MobileApp): Promise<RawElement[]> {
	await assertLease();
	return androidElements(await mcp().call("mobile_list_elements_on_screen", { device: app.device, format: "raw" }), app.id);
}

async function launch(app: MobileApp): Promise<void> {
	await assertLease();
	current = undefined;
	try {
		await mcp().call("mobile_launch_app", { device: app.device, packageName: app.id });
	} catch (error) {
		// 安卓桌面沒有 LAUNCHER 入口，monkey 起不來：按 Home 鍵，回到的正是這個 App 才算成功
		if (app.name !== "Home") throw error;
		await assertLease();
		await mcp().call("mobile_press_button", { device: app.device, button: "HOME" });
		const match = FOREGROUND.exec(await mcp().call("mobile_get_foreground_app", { device: app.device }));
		if (match?.[1] !== app.id) throw error;
	}
}

async function requireForeground(app: MobileApp, opening = false): Promise<void> {
	const deadline = Date.now() + (opening ? 8_000 : 0);
	do {
		await assertLease();
		const match = FOREGROUND.exec(await mcp().call("mobile_get_foreground_app", { device: app.device }));
		if (!match) throw new SafeError("MOBILE_PARSE_FAILED");
		if (match[1] === app.id) return;
		current = undefined;
		if (!opening || Date.now() >= deadline) break;
		await Bun.sleep(SETTLE_GAP_MS);
	} while (true);
	throw new SafeError("APP_NOT_FOREGROUND");
}

async function listElements(app: MobileApp): Promise<RawElement[]> {
	if (lastKey && app.name === "App") return fullAndroid(app);
	await assertLease();
	return parseElements(await mcp().call("mobile_list_elements_on_screen", { device: app.device, format: "json" }));
}

/** 滑動慣性、轉場動畫期間元素還在動：連讀到兩次指紋一致才回，避免拿到的 ID 一點就 SCREEN_CHANGED。 */
async function settledElements(app: MobileApp): Promise<RawElement[]> {
	let previous = await listElements(app);
	for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt++) {
		await Bun.sleep(SETTLE_GAP_MS);
		const next = await listElements(app);
		if (fingerprint(app.id, next) === fingerprint(app.id, previous)) return next;
		previous = next;
	}
	throw new SafeError("SCREEN_UNSTABLE");
}

/** 臨時 ID 只對最近一次 screen 有效；點擊前重讀畫面，目標元素不在原處（換了內容或位置）就拒絕，別處在動（跑馬燈、輪播）不管。 */
async function tap(id: unknown, action: string): Promise<Record<string, unknown>> {
	const target = typeof id === "string" && current?.screen.token === id.split(".")[0] ? current : undefined;
	if (!target) throw new SafeError("STALE_ID");
	const element = target.screen.targets.get(id as string);
	if (!element) throw new SafeError("ID_UNKNOWN");
	current = undefined;
	await checkedTap(target.app, element, action);
	return { tapped: id };
}

async function checkedTap(app: MobileApp, element: RawElement, action: string, selector?: Parameters<typeof findTarget>[1]) {
	if (!element.enabled) throw new SafeError("DISABLED");
	if (lastKey) await verifyEmulator(app.device);
	await requireForeground(app);
	const fresh = await listElements(app);
	const matches = selector ? [findTarget(fresh, selector)] : fresh.filter(e => sameElement(e, element));
	if (matches.length !== 1 || !matches[0] || !sameElement(matches[0], element)) throw new SafeError("SCREEN_CHANGED");
	await requireForeground(app);
	const method = action === "tap" ? "mobile_click_on_screen_at_coordinates" : action === "doubleTap" ? "mobile_double_tap_on_screen" : "mobile_long_press_on_screen_at_coordinates";
	await mcp().call(method, {device:app.device,...center(element)});
}

async function runAlias(config: MobileConfig, alias: Alias): Promise<Record<string, unknown>> {
	const app = await appFor(config, alias.app);
	current = undefined;
	for (const step of alias.steps) {
		if ("launch" in step) {
			await launch(app);
		} else if ("wait" in step) {
			await Bun.sleep(step.wait);
		} else if ("swipe" in step) {
			await requireForeground(app);
			await mcp().call("mobile_swipe_on_screen", { device: app.device, direction: step.swipe });
		} else {
			await requireForeground(app);
			const point = findTarget(await listElements(app), step.tap);
			// 可選步驟給時有時無的彈窗：找不到就跳過
			if (!point && step.optional) continue;
			if (!point) throw new SafeError("ALIAS_STEP_FAILED");
			await checkedTap(app, point, "tap", step.tap);
		}
	}
	return { alias: alias.name, steps: alias.steps.length };
}

// 只清理本次建立的子程序。中斷後由呼叫端重新查狀態，不自動補送。
let stopping = false;
let inFlight: Promise<unknown> | undefined;
async function shutdown() {
	if (stopping) return;
	stopping = true;
	child?.kill();
	await inFlight?.catch(() => {});
	child?.kill();
	await releaseIphone().catch(() => {});
	process.exit(0);
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

for await (const line of readLines(Bun.stdin.stream())) {
	let seq: unknown;
	let reply: Record<string, unknown>;
	try {
		const request: unknown = JSON.parse(line);
		if (!isObject(request)) throw new SafeError("REQUEST_INVALID");
		seq = Number.isSafeInteger(request.seq) ? request.seq : undefined;
		if (stopping) break;
		const operation = handle(request);
		inFlight = operation;
		reply = { ok: true, ...(await operation) };
	} catch (error) {
		// 非 SafeError 可能夾帶畫面原文，一律只回固定代碼
		current = undefined;
		reply = { ok: false, error: error instanceof SafeError ? error.code : "INTERNAL" };
	}
	inFlight = undefined;
	if (stopping) break;
	process.stdout.write(`${JSON.stringify({ seq, ...reply })}\n`);
}
await shutdown();
