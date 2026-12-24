import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SafeError } from "./errors";

const run = promisify(execFile);
const uuid = /^[A-F\d]{8}-(?:[A-F\d]{4}-){3}[A-F\d]{12}$/i;
const phone = /^com\.apple\.CoreSimulator\.SimDeviceType\.iPhone-\d+$/;
type Runtime = { identifier: string; version: string; isAvailable: boolean; supportedDeviceTypes: { identifier: string }[] };
type Device = { udid: string; name: string; state: string; isAvailable: boolean; deviceTypeIdentifier: string };
type Lease = { serial: string; name: string; runtime: string; model: string; directory: string };

// 每個 OMP 會話的 broker 只持有自己新建的模擬器，工具參數不能指定裝置或接管既有模擬器。
let lease: Lease | undefined;
export function hasIphone() { return !!lease; }

async function simctl(args: string[], timeout = 12_000) {
	try {
		const { stdout } = await run("/usr/bin/xcrun", ["simctl", ...args], { timeout, maxBuffer: 8 * 1024 * 1024 });
		return stdout.trim();
	} catch {
		throw new SafeError("IOS_" + args[0].toUpperCase() + "_FAILED");
	}
}

async function checkDevice(target: Lease, booted: boolean) {
	if (!uuid.test(target.serial)) throw new SafeError("DEVICE_MISMATCH");
	const { devices }: { devices: Record<string, Device[]> } = JSON.parse(await simctl(["list", "devices", "--json"]));
	const matches = devices[target.runtime]?.filter(d => d.udid === target.serial);
	if (matches?.length !== 1 || matches[0].name !== target.name || matches[0].deviceTypeIdentifier !== target.model)
		throw new SafeError("DEVICE_MISMATCH");
	if (booted && (!matches[0].isAvailable || matches[0].state !== "Booted")) throw new SafeError("DEVICE_UNAVAILABLE");
}

export async function iphoneSerial(directory: string) {
	const target = lease;
	if (!target || target.directory !== directory) throw new SafeError("LEASE_CHANGED");
	await checkDevice(target, true);
	return target.serial;
}

export async function claimIphone(directory: string) {
	if (lease) throw new SafeError("ALREADY_CLAIMED");
	const { runtimes }: { runtimes: Runtime[] } = JSON.parse(await simctl(["list", "runtimes", "--json"]));
	const runtime = runtimes.filter(r => r.isAvailable && /^com\.apple\.CoreSimulator\.SimRuntime\.iOS-[\d-]+$/.test(r.identifier)
		&& r.supportedDeviceTypes?.some(t => phone.test(t.identifier)))
		.sort((a,b) => b.version.localeCompare(a.version, "en", {numeric:true}))[0];
	const model = runtime?.supportedDeviceTypes.find(t => phone.test(t.identifier))?.identifier;
	if (!model) throw new SafeError("IOS_RUNTIME_UNAVAILABLE");
	const name = "safe-mobile-" + crypto.randomUUID();
	const serial = await simctl(["create", name, model, runtime.identifier], 25_000);
	if (!uuid.test(serial)) throw new SafeError("DEVICE_MISMATCH");
	lease = { serial, name, model, runtime: runtime.identifier, directory };
	try {
		await checkDevice(lease, false);
		await simctl(["bootstatus", serial, "-b"], 110_000);
		await iphoneSerial(directory);
	} catch (error) {
		await releaseIphone();
		throw error;
	}
}

// 僅回收本進程建立的臨時機。校驗失敗時不猜測目標，也不碰任何其他裝置。
export async function releaseIphone() {
	const target = lease;
	if (!target) return;
	await checkDevice(target, false);
	await simctl(["delete", target.serial], 30_000);
	lease = undefined;
}
