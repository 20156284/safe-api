import { mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

const STATE_PATH = join(homedir(), ".config", "safe-api", "projects.json");
type State = { on: string[]; off?: string[] };
const covers = (root: string, dir: string) => dir === root || dir.startsWith(root + "/");

async function readState(): Promise<State> {
	let state: State;
	try {
		state = JSON.parse(await readFile(STATE_PATH, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { on: [] };
		throw new Error("SAFE_STATE_INVALID");
	}
	for (const values of [state?.on, state?.off ?? []]) {
		if (!Array.isArray(values) || values.some(p => typeof p !== "string" || !isAbsolute(p)))
			throw new Error("SAFE_STATE_INVALID");
	}
	return state;
}

function enabled(state: State, dir: string) {
	const depth = (paths: string[]) => Math.max(-1, ...paths.filter(p => covers(p, dir)).map(p => p.length));
	const on = depth(state.on);
	return on >= 0 && on >= depth(state.off ?? []);
}

export async function isOn(cwd: string): Promise<boolean> {
	if (process.env.SAFE_API_ALWAYS_ON === "1") return true;
	try {
		return enabled(await readState(), await realpath(cwd));
	} catch {
		// 設定損壞時先保護輸出。setOn 仍會拒絕覆蓋原檔。
		return true;
	}
}

export async function setOn(cwd: string, on: boolean): Promise<void> {
	const dir = await realpath(cwd);
	const state = await readState();
	state.on = state.on.filter(p => p !== dir);
	state.off = (state.off ?? []).filter(p => p !== dir);
	if (on) state.on.push(dir);
	else if (enabled(state, dir)) state.off.push(dir);
	if (!state.off.length) delete state.off;
	await mkdir(dirname(STATE_PATH), { recursive: true, mode: 0o700 });
	const temp = STATE_PATH + "." + crypto.randomUUID();
	try {
		await writeFile(temp, JSON.stringify(state, null, "\t") + "\n", { mode: 0o600, flag: "wx" });
		await rename(temp, STATE_PATH);
	} finally {
		await unlink(temp).catch(() => {});
	}
}

// 長會話中的 .tmp 可能剛被清理。每次使用時以實際倉庫刷新子程序環境。
export async function tempEnv(cwd: string) {
	const dir = await realpath(cwd);
	let root = dir;
	while (!existsSync(join(root, ".git")) && !existsSync(join(root, "pubspec.yaml")) && !existsSync(join(root, "AGENTS.md"))) {
		if (root === dirname(root)) { root = dir; break; }
		root = dirname(root);
	}
	const tmp = join(root, ".tmp");
	await mkdir(tmp, { recursive: true, mode: 0o700 });
	if ((await realpath(tmp)) !== tmp) throw new Error("UNSAFE_TMP");
	return { TMPDIR: tmp, TMP: tmp, TEMP: tmp };
}
