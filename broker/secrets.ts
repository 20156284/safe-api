import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { SafeError } from "./errors";

export const KEYCHAIN_SERVICE = "safe-api";

/** 只認兩種引用：macOS 鑰匙圈 `keychain:<account>`，或權限 600 的檔案 `file:<path>`。 */
export async function resolveSecret(ref: string): Promise<string> {
	const colon = ref.indexOf(":");
	const scheme = ref.slice(0, colon);
	const rest = ref.slice(colon + 1);
	if (scheme === "keychain" && rest) {
		const proc = Bun.spawn(["/usr/bin/security", "find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", rest, "-w"], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
		});
		const value = (await new Response(proc.stdout).text()).replace(/\n$/, "");
		if ((await proc.exited) !== 0 || !value) throw new SafeError("SECRET_UNAVAILABLE", `keychain:${rest}`);
		return value;
	}
	if (scheme === "file" && rest) {
		const path = rest.replace(/^~(?=\/)/, homedir());
		const info = await stat(path).catch(() => undefined);
		if (!info?.isFile()) throw new SafeError("SECRET_UNAVAILABLE", ref);
		if ((info.mode & 0o077) !== 0) throw new SafeError("SECRET_FILE_PERMS", `${ref} must be chmod 600`);
		const value = (await Bun.file(path).text()).trim();
		if (!value) throw new SafeError("SECRET_UNAVAILABLE", ref);
		return value;
	}
	throw new SafeError("CONFIG_INVALID", "secret ref must be keychain:<account> or file:<path>");
}
