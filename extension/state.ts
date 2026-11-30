import { chmod, mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// 開關記在專案外；子目錄繼承上層專案的開關
const STATE_PATH = join(homedir(), ".config", "safe-api", "projects.json");

async function readOn(): Promise<string[]> {
	const raw = await Bun.file(STATE_PATH)
		.json()
		.catch(() => ({}));
	return Array.isArray(raw?.on) ? raw.on.filter((p: unknown): p is string => typeof p === "string") : [];
}

const covers = (root: string, dir: string) => dir === root || dir.startsWith(`${root}/`);

/** omp-safe 隔離會話固定開啟；其他會話按專案記錄。 */
export async function isOn(cwd: string): Promise<boolean> {
	if (process.env.SAFE_API_ALWAYS_ON === "1") return true;
	const dir = await realpath(cwd).catch(() => cwd);
	return (await readOn()).some(root => covers(root, dir));
}

export async function setOn(cwd: string, on: boolean): Promise<void> {
	const dir = await realpath(cwd).catch(() => cwd);
	const rest = (await readOn()).filter(root => !covers(root, dir));
	await mkdir(dirname(STATE_PATH), { recursive: true, mode: 0o700 });
	await Bun.write(STATE_PATH, `${JSON.stringify({ on: on ? [...rest, dir] : rest }, null, "\t")}\n`);
	await chmod(STATE_PATH, 0o600);
}
