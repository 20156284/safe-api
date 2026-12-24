import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { SafeError } from "./errors";
import { claimIphone, hasIphone, iphoneSerial } from "./ios";
import { parseMobileConfig, type MobileConfig } from "./mobile-config";

const home = homedir();
const dir = join(home, ".config/safe-api");
const owner = process.env.SAFE_OMP_OWNER;
const pid = Number(process.env.SAFE_OMP_PID);
const start = process.env.SAFE_OMP_CWD;
let selected = "";
type Repo = { alias: string; labels?: string[]; id?: string };
type Catalog = Record<string, Record<string, Repo>>;
const read = async (file: string) => {
	const f = Bun.file(file);
	if (!await f.exists()) return undefined;
	try { return await f.json(); } catch { throw new SafeError("CONFIG_INVALID"); }
};

async function leased(ownerKey: string) {
	const slots = [];
	for (let i = 1; i <= 8; i++) {
		const lock = await read(join(home, ".android/emu-pool", "pool_" + i + ".json"));
		if (lock?.pid !== pid || lock.who !== ownerKey || !Number.isSafeInteger(lock.since)) continue;
		const age = Date.now() - lock.since;
		if (age >= 0 && age < 8 * 3600_000)
			slots.push({ device: "pool_" + i, since: lock.since, serial: "emulator-" + (5708 + 2 * i) });
	}
	if (slots.length > 1) throw new SafeError("MULTIPLE_LEASES");
	return slots[0];
}

// Bot 的工作目錄與專案分離。映射只能選現有清單中的單一倉，不允許在會話中換綁。
let bound: string | undefined;
async function botTarget(cwd: string, catalog: Catalog) {
	const mappings = await read(join(dir, "bot-workspaces.json"));
	const entry = mappings && Object.hasOwn(mappings, cwd) ? mappings[cwd] : undefined;
	if (!entry) throw new SafeError("WORKSPACE_NOT_CONFIGURED");
	const { id, name, root, repo } = entry;
	const bot = await read(join(cwd, "bot.json"));
	if (![id, name, root, repo].every(v => typeof v === "string" && v.length > 0)
		|| bot?.id !== id || bot?.name !== name || bot?.agent !== "omp"
		|| !Object.hasOwn(catalog, root) || !Object.hasOwn(catalog[root], repo))
		throw new SafeError("WORKSPACE_NOT_CONFIGURED");
	const target = resolve(root, repo);
	if (!target.startsWith(root + sep) || (await realpath(target).catch(() => "")) !== target)
		throw new SafeError("REPO_NOT_CONFIGURED");
	const signature = JSON.stringify([cwd, id, name, root, repo]);
	if (bound && bound !== signature) throw new SafeError("LEASE_CHANGED");
	bound = signature;
	return { root: root as string, repo: repo as string };
}

async function workspaceScope(repo: unknown) {
	if (!start) return;
	const cwd = await realpath(start);
	if (hasIphone() && repo !== undefined && repo !== selected) throw new SafeError("RELEASE_BEFORE_SWITCH");
	const isBot = cwd.startsWith(join(home, ".orca/bots") + sep);
	if (process.env.SAFE_MOBILE_CONFIG) {
		if (isBot) throw new SafeError("WORKSPACE_NOT_CONFIGURED");
		return;
	}
	if (!owner || !Number.isSafeInteger(pid) || pid < 2) throw new SafeError("CONFIG_INVALID");
	const catalog: Catalog | undefined = await read(join(dir, "workspaces.json"));
	if (!catalog) {
		if (isBot) throw new SafeError("WORKSPACE_NOT_CONFIGURED");
		for (let d = cwd; d !== resolve(d, ".."); d = resolve(d, "..")) {
			if (await Bun.file(join(d, "scripts/emu-pool.mjs")).exists()) throw new SafeError("WORKSPACE_NOT_CONFIGURED");
		}
		return;
	}
	const target = isBot ? await botTarget(cwd, catalog) : undefined;
	const root = target?.root ?? Object.keys(catalog).sort((a, b) => b.length - a.length).find(r => cwd === r || cwd.startsWith(r + sep));
	if (!root) throw new SafeError("WORKSPACE_NOT_CONFIGURED");
	const options = catalog[root];
	const available = target ? [target.repo] : Object.keys(options).filter(n => {
		const path = resolve(root, n);
		if (!path.startsWith(root + sep)) throw new SafeError("CONFIG_INVALID");
		return cwd === path || cwd.startsWith(path + sep) || path.startsWith(cwd + sep);
	});
	return { cwd, root, options, available, owner, isBot };
}

// USB 狀態只沿用工作區與 Bot 身分校驗，不切倉、不讀寫模擬器租約。
export async function requireDeviceStatusWorkspace() {
	const scope = await workspaceScope(undefined);
	if (!scope || !["F", "W", "Z", "cp", "onv"].some(n => join(home, "project", n) === scope.root))
		throw new SafeError("WORKSPACE_NOT_CONFIGURED");
	const { cwd, root, available, options, isBot } = scope;
	for (const name of available) {
		const path = resolve(root, name);
		if (!isBot && cwd !== root && cwd !== path && !cwd.startsWith(path + sep)) continue;
		if (path.startsWith(root + sep) && /^[\w.-]+$/.test(options[name]?.alias ?? "")
			&& await realpath(path).catch(() => "") === path) return;
	}
	throw new SafeError("REPO_NOT_CONFIGURED");
}

export async function workspace(op: unknown, repo: unknown) {
	const scope = await workspaceScope(repo);
	if (!scope) return;
	const { root, options, available, owner } = scope;
	if (repo !== undefined) {
		if (selected && repo !== selected && await leased(owner)) throw new SafeError("RELEASE_BEFORE_SWITCH");
		if (op !== "list") throw new SafeError("SELECT_REPO_WITH_LIST");
		if (typeof repo !== "string" || !available.includes(repo)) throw new SafeError("REPO_NOT_CONFIGURED");
		selected = repo;
	}
	if (!selected && available.length === 1) selected = available[0];
	const slot = await leased(owner);
	if (op === "iosClaim" || hasIphone()) {
		if (!selected || !available.includes(selected)) throw new SafeError("SELECT_REPO_WITH_LIST");
		if (slot) throw new SafeError("MULTIPLE_LEASES");
		const directory = resolve(root, selected);
		if (await realpath(directory).catch(() => "") !== directory) throw new SafeError("REPO_NOT_CONFIGURED");
		if (op === "iosClaim") await claimIphone(directory);
		const serial = await iphoneSerial(directory);
		const config = parseMobileConfig({ devices: { ios: serial },
			apps: { Safari: { device: "ios", id: "com.apple.mobilesafari" } } });
		return { config, key: JSON.stringify([root, selected, serial]), directory: dir,
			status: { repo: selected, serial, platform: "ios" as const }, inputKey: undefined, labels: undefined };
	}
	const status = { repo: selected || undefined, repos: selected ? undefined : available,
		serial: slot?.serial, pool: join(root, "scripts/emu-pool.mjs"), who: owner, pid };
	const apps: Record<string, { device: string; id: string }> = {};
	let aliases = {};
	if (selected) {
		if (!available.includes(selected)) throw new SafeError("REPO_NOT_CONFIGURED");
		const directory = resolve(root, selected);
		if ((await realpath(directory).catch(() => "")) !== directory) throw new SafeError("REPO_NOT_CONFIGURED");
		const spec = options[selected];
		if (!spec || !/^[\w.-]+$/.test(spec.alias)) throw new SafeError("CONFIG_INVALID");
		const built = await read(join(root, selected, "build/app/outputs/apk/debug/output-metadata.json"));
		if (built && built.variantName !== "debug") throw new SafeError("DEBUG_PACKAGE_CHANGED");
		const id = spec.id ?? built?.applicationId;
		if (id !== undefined && typeof id !== "string") throw new SafeError("CONFIG_INVALID");
		if (spec.id && built?.applicationId && built.applicationId !== spec.id) throw new SafeError("DEBUG_PACKAGE_CHANGED");
		if (id && /^[a-zA-Z][\w]*(?:\.[\w]+)+$/.test(id) && !/^(android|com\.android|com\.google\.android)\./.test(id)) {
			apps.App = { device: "android", id };
		}
		apps.Web = { device:"android",id:"com.android.chrome" };
		apps.Home = { device:"android",id:"com.google.android.apps.nexuslauncher" };
		apps.Permission = { device:"android",id:"com.google.android.permissioncontroller" };
		aliases = Object.fromEntries(Object.entries(await read(join(dir,"aliases",spec.alias+".json")) ?? {})
			.filter(([name,a]) => spec.labels?.includes(name) && a && typeof a === "object" && "app" in a && Object.hasOwn(apps,String(a.app))));
	}
	if (op !== "list" && !selected) throw new SafeError("SELECT_REPO_WITH_LIST");
	if (op !== "list" && !slot) throw new SafeError("CLAIM_EMULATOR_WITH_LIST_PID_AND_WHO");
	const config: MobileConfig = parseMobileConfig({ devices:{android:slot?.device ?? "unclaimed"}, apps, aliases });
	const key = JSON.stringify([root, selected, slot, apps.App?.id]);
	// 副本與原倉可共用操作步驟，輸入資料則按完整相對路徑隔離。
	const inputKey = selected.includes("/") ? encodeURIComponent(root.split(sep).at(-1) + "/" + selected) : options[selected]?.alias;
	return { config, key, directory: dir, labels: options[selected]?.labels, inputKey,
		status: { ...status, needDebugBuild: selected && !apps.App ? true : undefined } };
}
