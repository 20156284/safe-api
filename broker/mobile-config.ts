import { homedir } from "node:os";
import { join } from "node:path";
import { SafeError } from "./errors";
import { isObject } from "./mask";

export const DEFAULT_MOBILE_CONFIG_PATH = join(homedir(), ".config", "safe-api", "mobile.json");

export const DIRECTIONS = ["up", "down", "left", "right"] as const;
export type Direction = (typeof DIRECTIONS)[number];

/** 已選定裝置的 App：同名 App 可配多台模擬器，運行時取第一台在線的。 */
export interface MobileApp {
	name: string;
	device: string;
	id: string;
}

export interface AppTargets {
	name: string;
	targets: { device: string; id: string }[];
}

export type AliasStep =
	| { launch: true }
	| { tap: TapTarget; optional: boolean }
	| { swipe: Direction }
	| { wait: number };

/** 按標識、文字，或按 screen 裡的角色加序號（從 1 數，負數倒數，-1 是最後一個；給沒有文字和標識的圖標鈕） */
export type TapTarget = { identifier: string } | { text: string } | { role: string; index: number };

export interface Alias {
	name: string;
	app: string;
	description?: string;
	steps: AliasStep[];
}

export interface MobileConfig {
	apps: Map<string, AppTargets>;
	aliases: Map<string, Alias>;
}

const MAX_WAIT_MS = 10_000;

export async function loadMobileConfig(path: string): Promise<MobileConfig> {
	const file = Bun.file(path);
	if (!(await file.exists())) throw new SafeError("CONFIG_MISSING");
	let raw: unknown;
	try {
		raw = await file.json();
	} catch {
		throw new SafeError("CONFIG_INVALID");
	}
	return parseMobileConfig(raw);
}

export function parseMobileConfig(raw: unknown): MobileConfig {
	if (!isObject(raw) || !isObject(raw.devices) || !isObject(raw.apps)) throw new SafeError("CONFIG_INVALID");
	const { devices } = raw;
	const apps = new Map<string, AppTargets>();
	for (const [name, app] of Object.entries(raw.apps)) {
		const targets = (Array.isArray(app) ? app : [app]).map((target, i) => {
			const where = Array.isArray(app) ? `apps.${name}[${i}]` : `apps.${name}`;
			if (!isObject(target) || typeof target.device !== "string" || typeof target.id !== "string") throw new SafeError("CONFIG_INVALID", where);
			const device = devices[target.device];
			if (typeof device !== "string") throw new SafeError("CONFIG_INVALID", `${where}.device`);
			return { device, id: target.id };
		});
		if (!targets.length) throw new SafeError("CONFIG_INVALID", `apps.${name}`);
		apps.set(name, { name, targets });
	}
	const aliases = new Map<string, Alias>();
	for (const [name, alias] of Object.entries(isObject(raw.aliases) ? raw.aliases : {})) {
		if (!isObject(alias) || typeof alias.app !== "string" || !apps.has(alias.app) || !Array.isArray(alias.steps)) {
			throw new SafeError("CONFIG_INVALID", `aliases.${name}`);
		}
		aliases.set(name, {
			name,
			app: alias.app,
			description: typeof alias.description === "string" ? alias.description : undefined,
			steps: alias.steps.map((step, i) => parseStep(step, `aliases.${name}.steps[${i}]`)),
		});
	}
	return { apps, aliases };
}

function parseStep(step: unknown, where: string): AliasStep {
	if (!isObject(step)) throw new SafeError("CONFIG_INVALID", where);
	if (step.launch === true) return { launch: true };
	if (isDirection(step.swipe)) return { swipe: step.swipe };
	if (typeof step.wait === "number" && step.wait > 0 && step.wait <= MAX_WAIT_MS) return { wait: step.wait };
	if (isObject(step.tap)) {
		const { identifier, text, role, index } = step.tap;
		const optional = step.optional === true;
		if (typeof identifier === "string" && identifier.length) return { tap: { identifier }, optional };
		if (typeof text === "string" && text.length) return { tap: { text }, optional };
		if (typeof role === "string" && role.length && Number.isInteger(index) && index !== 0) return { tap: { role, index: index as number }, optional };
	}
	throw new SafeError("CONFIG_INVALID", where);
}

export function isDirection(value: unknown): value is Direction {
	return DIRECTIONS.includes(value as Direction);
}
