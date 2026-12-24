"""Bounded checks of two pre-enrolled USB test phones. Never relay adb output."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import secrets
import signal
import stat
import subprocess
import sys
import tempfile
import time
from zipfile import ZipFile

HOME = Path.home()
SDK = HOME / "Library/Android/sdk"
ADB = SDK / "platform-tools/adb"
TOOLS = SDK / "build-tools/35.0.0"
ANDROID = SDK / "platforms/android-35/android.jar"
PINS = HOME / ".config/safe-api/test-phones.json"
ROOT = Path(__file__).resolve().parents[1]
PHONES = {"5T": "OnePlus5T", "8T": "OnePlus8T"}


def run(*cmd, cwd=None, timeout=6, strict=True, binary=False):
    # No caller-provided ADB server, Java options, PATH or arbitrary APK.
    env = dict(HOME=str(HOME), PATH="/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL="C")
    tmp = str(cwd or ROOT / ".tmp")
    env.update(TMPDIR=tmp, TMP=tmp, TEMP=tmp)
    if cwd:
        env["JAVA_TOOL_OPTIONS"] = "-Djava.io.tmpdir=" + tmp + " -Duser.home=" + tmp
    result = subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, cwd=cwd, env=env,
                            timeout=timeout, check=strict)
    return result.stdout if binary else result.stdout.decode("utf-8", "replace")


def usb_devices(node):
    if isinstance(node, list):
        for item in node:
            yield from usb_devices(item)
    elif isinstance(node, dict):
        serial = node.get("USB Serial Number")
        if isinstance(serial, str) and serial:
            yield serial, node.get("USB Product Name")
        yield from usb_devices(node.get("IORegistryEntryChildren", []))


def inventory(config):
    salt, pins = config["salt"], config["phones"]
    if (not re.fullmatch("[0-9a-f]{64}", salt) or set(pins) != set(PHONES)
            or len(set(pins.values())) != 2
            or any(not re.fullmatch("[0-9a-f]{64}", p) for p in pins.values())):
        raise ValueError
    usb = list(usb_devices(plistlib.loads(run("/usr/sbin/ioreg", "-p", "IOUSB", "-l", "-a", binary=True))))
    rows = [r.split() for r in run(ADB, "devices", "-l").splitlines() if len(r.split()) >= 2]
    result, targets = {}, {}
    for name, device in PHONES.items():
        matches = [(s, product) for s, product in usb
                   if hashlib.sha256((salt + ":" + s).encode()).hexdigest() == pins[name]]
        if len(matches) != 1:
            result[name] = "ambiguous" if matches else "not_connected"
            continue
        serial, product = matches[0]
        found = [row for row in rows if row[0] == serial]
        if product != "OnePlus " + name:
            result[name] = "unverified"
        elif len(found) != 1:
            result[name] = "ambiguous" if found else "unavailable"
        else:
            row = found[0]
            ids = [t[13:] for t in row if re.fullmatch(r"transport_id:[1-9][0-9]*", t)]
            if not any(t.startswith("usb:") for t in row):
                result[name] = "unverified"
            elif row[1] in ("offline", "unauthorized"):
                result[name] = row[1]
            elif row[1] != "device" or "device:" + device not in row or len(ids) != 1:
                result[name] = "unverified"
            else:
                result[name] = "ready"
                targets[name] = (ids[0], serial)
    return result, targets


def build(folder):
    # Fresh package and signing key per check. No permissions, inputs, services or network.
    pkg = "local.safeapi.probe.p" + secrets.token_hex(10)
    (folder / "AndroidManifest.xml").write_text(f"""<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="{pkg}">
      <uses-sdk android:minSdkVersion="23" android:targetSdkVersion="35"/>
      <application android:label="Offline device check" android:allowBackup="false" android:testOnly="true" android:theme="@android:style/Theme.Material.Light.NoActionBar">
        <activity android:name=".Probe" android:exported="true" android:excludeFromRecents="true" android:noHistory="true"/>
      </application></manifest>""")
    (folder / "Probe.java").write_text(f"""package {pkg};
        public final class Probe extends android.app.Activity {{
          public void onCreate(android.os.Bundle state) {{
            super.onCreate(state);
            android.widget.TextView t = new android.widget.TextView(this);
            t.setText("Offline device check"); t.setGravity(17); setContentView(t);
          }}
        }}""")
    java = Path(run("/usr/libexec/java_home", "-v", "17").strip()) / "bin"

    def tool(*args):
        return run(*args, cwd=folder, timeout=25)
    tool(TOOLS / "aapt", "package", "-f", "-M", "AndroidManifest.xml", "-I", ANDROID, "-F", "base.apk")
    tool(java / "javac", "-source", "8", "-target", "8", "-proc:none", "-classpath", ANDROID, "Probe.java")
    tool(TOOLS / "d8", "--min-api", "23", "--lib", ANDROID, "Probe.class")
    with ZipFile(folder / "base.apk", "a") as apk:
        apk.write(folder / "classes.dex", "classes.dex")
    tool(TOOLS / "zipalign", "4", "base.apk", "aligned.apk")
    tool(java / "keytool", "-genkeypair", "-keystore", "temp.p12", "-storepass", "offline-test",
         "-alias", "probe", "-keyalg", "RSA", "-validity", "1", "-dname", "CN=Offline Device Probe")
    tool(TOOLS / "apksigner", "sign", "--ks", "temp.p12", "--ks-pass", "pass:offline-test",
         "--out", "probe.apk", "aligned.apk")
    tool(TOOLS / "apksigner", "verify", "probe.apk")
    if "uses-permission" in tool(TOOLS / "aapt", "dump", "permissions", "probe.apk"):
        raise ValueError
    return pkg, folder / "probe.apk"


def idle(shell, serial):
    for cmd in run("/bin/ps", "-axo", "command=").splitlines():
        if serial in cmd and any(k in cmd for k in ("flutter_tools.snapshot", "scrcpy", "adb -s")):
            return "busy"
    if shell("am", "get-current-user").strip() != "0":
        return "other_profile"
    policy = shell("dumpsys", "window", "policy")
    if ("mWakefulness=Awake" not in shell("dumpsys", "power")
            or "showing=false" not in policy or "inputRestricted=false" not in policy
            or re.search(r"\b(?:showing|inputRestricted)=true\b", policy)):
        return "screen_not_ready"
    home = shell("cmd", "package", "resolve-activity", "--brief", "-a",
                 "android.intent.action.MAIN", "-c", "android.intent.category.HOME").strip().splitlines()[-1].split("/")[0]
    if home not in {"net.oneplus.launcher", "com.oneplus.launcher", "com.android.launcher3",
                    "com.oppo.launcher", "com.android.launcher"} or not foreground(shell, home):
        return "busy"
    return "idle"


def foreground(shell, package):
    lines = [l for l in shell("dumpsys", "activity", "activities").splitlines()
             if re.search(r"\b(?:mResumedActivity|topResumedActivity)[:=]", l)]
    return bool(lines) and all(" u0 " + package + "/" in line for line in lines)


def check(target, pkg, apk):
    transport, serial = target
    def adb(*args, timeout=8):
        return run(ADB, "-t", transport, *args, timeout=timeout)
    def shell(*args):
        return adb("shell", *args)
    def installed():
        reply = shell("pm", "list", "packages", "--user", "0", pkg)
        if reply.strip() not in ("", "package:" + pkg):
            raise ValueError
        return bool(reply.strip())

    result = dict(adb="ready", install=False, launch=False, foreground=False, cleanup="not_needed")
    attempted = False
    try:
        state = idle(shell, serial)
        if state == "busy":
            # Recheck transient foreground transitions once, without changing the phone.
            time.sleep(1)
            state = idle(shell, serial)
        if state != "idle":
            return dict(result, state=state)
        if installed():
            return dict(result, state="already_present")
        attempted = True
        result["state"] = "install_failed"
        if "Success" not in adb("install", "-t", "-R", str(apk), timeout=35) or not installed():
            return result
        result["install"] = True
        result["state"] = "launch_failed"
        launched = shell("am", "start", "-W", "--user", "0", "-n", pkg + "/.Probe")
        result["launch"] = "Status: ok" in launched
        result["foreground"] = result["launch"] and foreground(shell, pkg)
        result["state"] = "passed" if result["foreground"] else "foreground_unconfirmed"
    except Exception:
        result.setdefault("state", "preflight_failed")
    finally:
        if attempted:
            try:
                if installed():
                    adb("uninstall", pkg, timeout=18)
                result["cleanup"] = "absent" if not installed() else "pending"
            except Exception:
                result["cleanup"] = "unconfirmed"
            if result["cleanup"] != "absent":
                result["state"] = "cleanup_unconfirmed"
                result["probe"] = pkg
    return result


MODES = {"--status": tuple(PHONES), "--self-test": tuple(PHONES),
         "--self-test-5t": ("5T",), "--self-test-8t": ("8T",)}


def main(mode):
    requested = MODES[mode]

    def both(value):
        return {key: value for key in requested}
    if not PINS.exists():
        return both("unbound")
    with os.fdopen(os.open(PINS, os.O_RDONLY | os.O_NOFOLLOW)) as file:
        meta = os.fstat(file.fileno())
        if not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.getuid() or meta.st_mode & 0o077:
            return both("unbound")
        config = json.load(file)
        status, targets = inventory(config)
        status = {k: status[k] for k in requested}
        targets = {k: targets[k] for k in requested if k in targets}
        if mode == "--status" or not targets:
            return status
        try:
            fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return both("busy")
        temp = ROOT / ".tmp"
        temp.mkdir(exist_ok=True)
        if temp.resolve() != temp:
            return both("unsafe_temp")
        with tempfile.TemporaryDirectory(dir=temp, prefix="device-probe-") as folder:
            try:
                pkg, apk = build(Path(folder))
            except Exception:
                return {k: "build_failed" if k in targets else v for k, v in status.items()}
            for name, target in targets.items():
                now, verified = inventory(config)
                if verified.get(name) != target:
                    status[name] = "transport_changed"
                    continue
                status[name] = check(target, pkg, apk)
            return status


if __name__ == "__main__":
    if len(sys.argv) != 2 or sys.argv[1] not in MODES:
        sys.exit(2)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
    try:
        output = main(sys.argv[1])
    except Exception:
        output = dict.fromkeys(MODES[sys.argv[1]], "unavailable")
    print(json.dumps(output, separators=(",", ":")))
    if sys.argv[1] != "--status" and not all(isinstance(v, dict) and v["state"] == "passed" for v in output.values()):
        sys.exit(1)
