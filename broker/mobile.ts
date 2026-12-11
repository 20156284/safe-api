#!/usr/bin/env bun
// safe_mobile 常駐進程：stdin 每行一條請求，原版 Mobile MCP 作為子程序；stdout 每行只寫過濾後的結果
import { join } from "node:path";
import { SafeError } from "./errors";
import { readLines } from "./lines";
import { McpChild } from "./mcp";
import { type Alias, DEFAULT_MOBILE_CONFIG_PATH, isDirection, loadMobileConfig, type MobileApp, type MobileConfig } from "./mobile-config";
import { isObject } from "./mask";
import { buildScreen, center, findCenter, fingerprint, parseElements, type RawElement, type Screen, sameElement } from "./screen";

const MCP_ENTRY = join(import.meta.dir, "..", "node_modules", "@mobilenext", "mobile-mcp", "lib", "index.js");
const FOREGROUND = /\(([A-Za-z0-9_.-]+)\)(?:, activity: [^\n]*)?$/;
const SIMULATOR_TYPES: Record<string, true> = { simulator: true, emulator: true };
const SETTLE_ATTEMPTS = 5;
const SETTLE_GAP_MS = 300;

let child: McpChild | undefined;
let current: { app: MobileApp; screen: Screen } | undefined;

function mcp(): McpChild {
	if (child) return child;
	const node = Bun.which("node");
	if (!node) throw new SafeError("MOBILE_UNAVAILABLE");
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: process.env.HOME ?? "",
		MOBILEMCP_DISABLE_TELEMETRY: "1",
	};
	if (process.env.ANDROID_HOME) env.ANDROID_HOME = process.env.ANDROID_HOME;
	child = new McpChild([node, MCP_ENTRY], env);
	return child;
}

async function handle(request: Record<string, unknown>): Promise<Record<string, unknown>> {
	const config = await loadMobileConfig(process.env.SAFE_MOBILE_CONFIG || DEFAULT_MOBILE_CONFIG_PATH);
	switch (request.op) {
		case "list":
			return {
				apps: [...config.apps.keys()],
				aliases: [...config.aliases.values()].map(({ name, app, description }) => ({ name, app, description })),
			};
		case "launch": {
			const app = await appFor(config, request.app);
			await launch(app);
			return { launched: app.name };
		}
		case "screen": {
			const app = await appFor(config, request.app);
			await requireForeground(app);
			const screen = buildScreen(app.id, await settledElements(app), request.masked !== false);
			current = { app, screen };
			return { app: app.name, elements: screen.elements };
		}
		case "tap":
			return tap(request.id);
		case "swipe": {
			const app = await appFor(config, request.app);
			if (!isDirection(request.direction)) throw new SafeError("REQUEST_INVALID");
			await requireForeground(app);
			current = undefined;
			await mcp().call("mobile_swipe_on_screen", { device: app.device, direction: request.direction });
			return { swiped: request.direction };
		}
		case "alias": {
			const alias = typeof request.alias === "string" ? config.aliases.get(request.alias) : undefined;
			if (!alias) throw new SafeError("ALIAS_NOT_CONFIGURED");
			return runAlias(config, alias);
		}
		default:
			throw new SafeError("REQUEST_INVALID");
	}
}

/** 每次都重查裝置：模擬器可能中途關掉；按配置順序取第一台在線的，配到實機一律拒絕。 */
async function appFor(config: MobileConfig, name: unknown): Promise<MobileApp> {
	const app = typeof name === "string" ? config.apps.get(name) : undefined;
	if (!app) throw new SafeError("APP_NOT_CONFIGURED");
	let listed: unknown;
	try {
		listed = JSON.parse(await mcp().call("mobile_list_available_devices", {}));
	} catch (error) {
		throw error instanceof SafeError ? error : new SafeError("MOBILE_PARSE_FAILED");
	}
	const devices = isObject(listed) && Array.isArray(listed.devices) ? listed.devices : [];
	for (const target of app.targets) {
		const device = devices.find(d => isObject(d) && d.id === target.device);
		if (!isObject(device) || device.state !== "online") continue;
		if (typeof device.type !== "string" || !SIMULATOR_TYPES[device.type]) throw new SafeError("DEVICE_NOT_SIMULATOR");
		return { name: app.name, ...target };
	}
	throw new SafeError("DEVICE_UNAVAILABLE");
}

async function launch(app: MobileApp): Promise<void> {
	current = undefined;
	await mcp().call("mobile_launch_app", { device: app.device, packageName: app.id });
}

async function requireForeground(app: MobileApp): Promise<void> {
	const match = FOREGROUND.exec(await mcp().call("mobile_get_foreground_app", { device: app.device }));
	if (!match) throw new SafeError("MOBILE_PARSE_FAILED");
	if (match[1] !== app.id) {
		current = undefined;
		throw new SafeError("APP_NOT_FOREGROUND");
	}
}

function listElements(app: MobileApp): Promise<string> {
	return mcp().call("mobile_list_elements_on_screen", { device: app.device, format: "json" });
}

/** 滑動慣性、轉場動畫期間元素還在動：連讀到兩次指紋一致才回，避免拿到的 ID 一點就 SCREEN_CHANGED。 */
async function settledElements(app: MobileApp): Promise<RawElement[]> {
	let previous = parseElements(await listElements(app));
	for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt++) {
		await Bun.sleep(SETTLE_GAP_MS);
		const next = parseElements(await listElements(app));
		if (fingerprint(app.id, next) === fingerprint(app.id, previous)) return next;
		previous = next;
	}
	return previous;
}

/** 臨時 ID 只對最近一次 screen 有效；點擊前重讀畫面，目標元素不在原處（換了內容或位置）就拒絕，別處在動（跑馬燈、輪播）不管。 */
async function tap(id: unknown): Promise<Record<string, unknown>> {
	const target = typeof id === "string" && current?.screen.token === id.split(".")[0] ? current : undefined;
	if (!target) throw new SafeError("STALE_ID");
	const element = target.screen.targets.get(id as string);
	if (!element) throw new SafeError("ID_UNKNOWN");
	current = undefined;
	await requireForeground(target.app);
	if (!parseElements(await listElements(target.app)).some(e => sameElement(e, element))) throw new SafeError("SCREEN_CHANGED");
	await mcp().call("mobile_click_on_screen_at_coordinates", { device: target.app.device, ...center(element) });
	return { tapped: id };
}

async function runAlias(config: MobileConfig, alias: Alias): Promise<Record<string, unknown>> {
	const app = await appFor(config, alias.app);
	current = undefined;
	for (const [i, step] of alias.steps.entries()) {
		if ("launch" in step) {
			await launch(app);
		} else if ("wait" in step) {
			await Bun.sleep(step.wait);
		} else if ("swipe" in step) {
			await requireForeground(app);
			await mcp().call("mobile_swipe_on_screen", { device: app.device, direction: step.swipe });
		} else {
			await requireForeground(app);
			const point = findCenter(parseElements(await listElements(app)), step.tap);
			// 可選步驟給時有時無的彈窗：找不到就跳過
			if (!point && step.optional) continue;
			if (!point) throw new SafeError("ALIAS_STEP_FAILED", `${alias.name}#${i + 1}`);
			await mcp().call("mobile_click_on_screen_at_coordinates", { device: app.device, ...point });
		}
	}
	return { alias: alias.name, steps: alias.steps.length };
}

for await (const line of readLines(Bun.stdin.stream())) {
	let seq: unknown;
	let reply: Record<string, unknown>;
	try {
		const request: unknown = JSON.parse(line);
		if (!isObject(request)) throw new SafeError("REQUEST_INVALID");
		seq = request.seq;
		reply = { ok: true, ...(await handle(request)) };
	} catch (error) {
		// 非 SafeError 可能夾帶畫面原文，一律只回固定代碼
		reply = { ok: false, error: error instanceof SafeError ? error.message : "INTERNAL" };
	}
	process.stdout.write(`${JSON.stringify({ seq, ...reply })}\n`);
}
child?.kill();
