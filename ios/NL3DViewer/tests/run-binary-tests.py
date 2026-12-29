"""Run the distributed NL3DViewer.xcframework in a minimal iOS Simulator host app.

Links ONLY Build/NL3DViewer.xcframework (zero component source files).
Usage: python3 ios/NL3DViewer/tests/run-binary-tests.py
"""
import argparse
import json
import pathlib
import plistlib
import shutil
import subprocess
import time

TWO_PARTS_OBJ = """mtllib two_parts.mtl
o RedBox
usemtl RedMat
v -10 -10 -10
v  10 -10 -10
v  10  10 -10
v -10  10 -10
v -10 -10  10
v  10 -10  10
v  10  10  10
v -10  10  10
f 5 6 7 8
f 2 1 4 3
f 1 5 8 4
f 6 2 3 7
f 4 8 7 3
f 1 2 6 5
o GlassPlate
usemtl BlueGlass
v -14 -14 14
v  14 -14 14
v  14  14 14
v -14  14 14
f 9 10 11 12
"""

TWO_PARTS_MTL = """newmtl RedMat
Kd 0.85 0.20 0.18
Ks 0.25 0.25 0.25
Ns 48
d 1.0

newmtl BlueGlass
Kd 0.15 0.55 0.95
Ks 0.40 0.40 0.40
Ns 64
d 0.45
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--modes", nargs="+", choices=["navigation", "disabled", "modal", "cancel", "delete", "invalid"])
    args = parser.parse_args()

    root = pathlib.Path(__file__).resolve().parents[1]
    repo = root.parents[1]
    xcfw = root / "Build" / "NL3DViewer.xcframework"
    assert (xcfw / "Info.plist").is_file(), f"Missing XCFramework at {xcfw}; run build-component.sh first"

    # Guardrail: no browser assets or WebKit/JSC linkage in XCFramework.
    for path in xcfw.rglob("*"):
        if path.is_file():
            assert path.suffix.lower() not in (".js", ".html", ".wasm"), f"Unexpected web asset in XCFramework: {path}"
    sim_fw_src = xcfw / "ios-arm64_x86_64-simulator" / "NL3DViewer.framework"
    otool = subprocess.check_output(["otool", "-L", str(sim_fw_src / "NL3DViewer")], text=True)
    assert "WebKit" not in otool and "JavaScriptCore" not in otool, f"Forbidden WebKit linkage:\n{otool}"

    work = root / "Build" / "binary-tests"
    app = work / "NL3DBinaryPreview.app"
    if app.exists():
        shutil.rmtree(app)
    framework = app / "Frameworks" / "NL3DViewer.framework"
    shutil.copytree(sim_fw_src, framework)

    identifier = "com.itensoft.NL3DBinaryPreviewTest"
    info = {
        "CFBundleIdentifier": identifier,
        "CFBundleExecutable": "NL3DBinaryPreview",
        "CFBundleName": "NL3D Binary Test",
        "CFBundlePackageType": "APPL",
        "CFBundleVersion": "1",
        "CFBundleShortVersionString": "1.0",
        "MinimumOSVersion": "15.0",
        "UIDeviceFamily": [1, 2],
        "UILaunchScreen": {},
        "UIApplicationSceneManifest": {
            "UIApplicationSupportsMultipleScenes": False,
            "UISceneConfigurations": {
                "UIWindowSceneSessionRoleApplication": [{
                    "UISceneConfigurationName": "NL3DBinaryTest",
                    "UISceneDelegateClassName": "NL3DBinaryHost",
                }]
            },
        },
    }
    (app / "Info.plist").write_bytes(plistlib.dumps(info))
    (app / "two_parts.obj").write_text(TWO_PARTS_OBJ, encoding="utf-8")
    (app / "two_parts.mtl").write_text(TWO_PARTS_MTL, encoding="utf-8")

    samples = ["two_parts.obj"]
    for fixture_name in ("ball-tip.sldprt", "glass-box.sldprt"):
        src = repo / "tests" / "fixtures" / fixture_name
        if src.is_file():
            shutil.copy2(src, app / fixture_name)
            samples.append(fixture_name)

    sdk = subprocess.check_output(["xcrun", "--sdk", "iphonesimulator", "--show-sdk-path"], text=True).strip()
    subprocess.run([
        "xcrun", "clang", "-fobjc-arc", "-fmodules", "-target", "arm64-apple-ios15.0-simulator",
        "-isysroot", sdk, "-F", str(app / "Frameworks"), "-framework", "NL3DViewer",
        "-framework", "UIKit", "-framework", "MetalKit", "-Wl,-rpath,@executable_path/Frameworks",
        str(root / "tests" / "BinaryPreviewHost.m"), "-o", str(app / "NL3DBinaryPreview"),
    ], check=True)
    subprocess.run(["codesign", "--force", "--sign", "-", str(framework)], check=True)
    subprocess.run(["codesign", "--force", "--sign", "-", str(app)], check=True)

    inventory = json.loads(subprocess.check_output(["xcrun", "simctl", "list", "devices", "available", "-j"]))
    candidates = [
        (runtime, device)
        for runtime, devices in inventory["devices"].items()
        if "iOS" in runtime
        for device in devices
        if "iPhone" in device["name"]
    ]
    runtime, device = max(candidates, key=lambda item: (item[1]["state"] == "Booted", item[0]))
    udid = device["udid"]
    started_here = device["state"] != "Booted"

    try:
        if started_here:
            subprocess.run(["xcrun", "simctl", "boot", udid], check=True)
        subprocess.run(["xcrun", "simctl", "bootstatus", udid, "-b"], check=True)
        subprocess.run(["xcrun", "simctl", "install", udid, str(app)], check=True)
        container = pathlib.Path(subprocess.check_output(
            ["xcrun", "simctl", "get_app_container", udid, identifier, "data"], text=True
        ).strip())
        docs = container / "Documents"
        result_file = docs / "result.json"

        cases = [(s, "navigation") for s in samples] + [
            ("two_parts.obj", "disabled"),
            ("two_parts.obj", "modal"),
            ("two_parts.obj", "cancel"),
            ("two_parts.obj", "delete"),
            ("two_parts.obj", "invalid"),
        ]
        if args.modes:
            cases = [(s, m) for s, m in cases if m in args.modes]

        summary = []
        for sample, mode in cases:
            for name in ("result.json", "progress.json", "initial.png", "mutated.png", "reset.png"):
                (docs / name).unlink(missing_ok=True)
            subprocess.run(
                ["xcrun", "simctl", "launch", "--terminate-running-process", udid, identifier, mode, sample],
                check=True,
                stdout=subprocess.DEVNULL,
            )
            deadline = time.monotonic() + 60
            while not result_file.exists() and time.monotonic() < deadline:
                time.sleep(0.3)
            evidence = root / "Build" / "native-binary-results" / f"{pathlib.Path(sample).stem}-{mode}"
            if evidence.exists():
                shutil.rmtree(evidence)
            shutil.copytree(docs, evidence, dirs_exist_ok=True)
            result = json.loads(result_file.read_text()) if result_file.exists() else {"ok": False, "error": "No result.json"}
            entry = {"sample": sample, "mode": mode, "device": device["name"], "runtime": runtime, **result}
            summary.append(entry)
            print(json.dumps(entry, ensure_ascii=False), flush=True)
            assert entry["ok"], entry

        (root / "Build" / "native-binary-results" / "summary.json").write_text(
            json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8"
        )
    finally:
        subprocess.run(["xcrun", "simctl", "terminate", udid, identifier], capture_output=True)
        subprocess.run(["xcrun", "simctl", "uninstall", udid, identifier], capture_output=True)
        if started_here:
            subprocess.run(["xcrun", "simctl", "shutdown", udid], capture_output=True)


if __name__ == "__main__":
    main()
