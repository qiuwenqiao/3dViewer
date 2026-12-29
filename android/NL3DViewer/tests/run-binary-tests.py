"""Verify the distributed NL3DViewer.aar in a minimal Android host APK (zero Gradle, zero component source).

Usage: python3 android/NL3DViewer/tests/run-binary-tests.py [--minify] [--modes view,controls,...]
"""
import argparse
import hashlib
import json
import os
import pathlib
import shutil
import struct
import subprocess
import time
import xml.etree.ElementTree as ET
import zipfile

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


def assert_elf_16k_aligned(so_path: pathlib.Path):
    data = so_path.read_bytes()
    assert data[:4] == b"\x7fELF", f"Not ELF: {so_path}"
    ei_class = data[4]
    if ei_class == 2:  # 64-bit ELF
        e_phoff = struct.unpack_from("<Q", data, 32)[0]
        e_phentsize, e_phnum = struct.unpack_from("<HH", data, 54)
        for i in range(e_phnum):
            off = e_phoff + i * e_phentsize
            p_type = struct.unpack_from("<I", data, off)[0]
            if p_type == 1:  # PT_LOAD
                p_align = struct.unpack_from("<Q", data, off + 48)[0]
                assert p_align >= 16384, f"{so_path} PT_LOAD align={p_align} < 16384"
    elif ei_class == 1:  # 32-bit ELF
        e_phoff = struct.unpack_from("<I", data, 28)[0]
        e_phentsize, e_phnum = struct.unpack_from("<HH", data, 42)
        for i in range(e_phnum):
            off = e_phoff + i * e_phentsize
            p_type = struct.unpack_from("<I", data, off)[0]
            if p_type == 1:
                p_align = struct.unpack_from("<I", data, off + 28)[0]
                assert p_align >= 16384, f"{so_path} PT_LOAD align={p_align} < 16384"


def main():
    root = pathlib.Path(__file__).resolve().parents[1]
    repo = root.parents[1]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=pathlib.Path, default=root / "Build/binary-tests")
    parser.add_argument("--modes", help="Comma-separated subset of view,controls,cancelReopen,activity,uri,delete,invalid")
    parser.add_argument("--minify", action="store_true", help="Shrink host + AAR with R8 using consumer-rules.pro")
    args = parser.parse_args()

    sdk = pathlib.Path(os.environ.get("ANDROID_SDK_ROOT", os.environ.get("ANDROID_HOME", str(pathlib.Path.home() / "Library/Android/sdk"))))
    platform = sdk / "platforms" / os.environ.get("V3D_ANDROID_PLATFORM", "android-33") / "android.jar"
    build_tools = sdk / "build-tools" / os.environ.get("V3D_ANDROID_BUILD_TOOLS", "33.0.0")
    adb = str(sdk / "platform-tools/adb")
    if subprocess.check_output([adb, "shell", "getprop", "sys.boot_completed"], text=True).strip() != "1":
        raise SystemExit("Android emulator/device has not completed boot.")

    aar_path = root / "Build/NL3DViewer.aar"
    assert aar_path.is_file(), f"Missing AAR at {aar_path}; run build-component.sh first"

    work = args.output.resolve()
    if work.exists():
        shutil.rmtree(work)
    work.mkdir(parents=True)

    aar = work / "aar"
    with zipfile.ZipFile(aar_path) as z:
        assert not any(n.endswith((".js", ".html", ".wasm")) for n in z.namelist()), "Forbidden web asset in AAR"
        z.extractall(aar)
    for so in (aar / "jni").rglob("*.so"):
        assert_elf_16k_aligned(so)

    assets = aar / "assets"
    (assets / "two_parts.obj").write_text(TWO_PARTS_OBJ, encoding="utf-8")
    (assets / "two_parts.mtl").write_text(TWO_PARTS_MTL, encoding="utf-8")
    samples = ["two_parts.obj"]
    for fixture_name in ("ball-tip.sldprt", "glass-box.sldprt"):
        src = repo / "tests" / "fixtures" / fixture_name
        if src.is_file():
            shutil.copy2(src, assets / fixture_name)
            samples.append(fixture_name)

    identifier = "com.itensoft.nl3dviewer.tests"
    android = "{http://schemas.android.com/apk/res/android}"
    ET.register_namespace("android", "http://schemas.android.com/apk/res/android")
    manifest = ET.parse(aar / "AndroidManifest.xml")
    manifest.getroot().set("package", identifier)
    manifest.find("uses-sdk").set(android + "targetSdkVersion", "33")
    app = manifest.find("application")
    app.set(android + "debuggable", "true")
    app.set(android + "hardwareAccelerated", "true")
    app.set(android + "extractNativeLibs", "true")
    ET.SubElement(app, "activity", {
        android + "name": identifier + ".BinaryPreviewHost",
        android + "exported": "true",
        android + "theme": "@android:style/Theme.Material.NoActionBar",
    })
    ET.SubElement(app, "provider", {
        android + "name": identifier + ".ModelProvider",
        android + "authorities": identifier + ".models",
        android + "exported": "false",
    })
    manifest.write(work / "AndroidManifest.xml", encoding="utf-8", xml_declaration=True)

    classes = work / "classes"
    classes.mkdir()
    subprocess.run([
        "javac", "--release", "8",
        "-classpath", os.pathsep.join([str(platform), str(aar / "classes.jar")]),
        "-d", str(classes),
        str(root / "tests/BinaryPreviewHost.java"),
        str(root / "tests/ModelProvider.java"),
    ], check=True)
    host_jar = work / "host.jar"
    subprocess.run(["jar", "cf", str(host_jar), "-C", str(classes), "."], check=True)

    dex = work / "dex"
    dex.mkdir()
    if args.minify:
        rules = work / "consumer-test.pro"
        rules.write_text(
            (aar / "proguard.txt").read_text()
            + "\n-keep class com.itensoft.nl3dviewer.tests.** { *; }\n",
            encoding="utf-8",
        )
        subprocess.run([
            "java", "-cp", str(build_tools / "lib/d8.jar"), "com.android.tools.r8.R8",
            "--release", "--min-api", "26", "--lib", str(platform),
            "--pg-conf", str(rules), "--output", str(dex),
            str(host_jar), str(aar / "classes.jar"),
        ], check=True)
    else:
        subprocess.run([
            str(build_tools / "d8"), "--min-api", "26", "--lib", str(platform),
            "--output", str(dex), str(host_jar), str(aar / "classes.jar"),
        ], check=True)

    unsigned = work / "unsigned.apk"
    subprocess.run([
        str(build_tools / "aapt2"), "link", "-o", str(unsigned), "-I", str(platform),
        "--manifest", str(work / "AndroidManifest.xml"), "-A", str(assets),
    ], check=True)
    with zipfile.ZipFile(unsigned, "a", zipfile.ZIP_DEFLATED) as z:
        z.write(dex / "classes.dex", "classes.dex")
        for lib in (aar / "jni").rglob("*.so"):
            z.write(lib, "lib/" + lib.relative_to(aar / "jni").as_posix(), compress_type=zipfile.ZIP_STORED)

    aligned = work / "aligned.apk"
    subprocess.run([str(build_tools / "zipalign"), "-f", "4", str(unsigned), str(aligned)], check=True)
    keystore = work / "test.keystore"
    subprocess.run([
        "keytool", "-genkeypair", "-keystore", str(keystore),
        "-storepass", "android", "-keypass", "android", "-alias", "test",
        "-dname", "CN=NL3D Binary Test", "-keyalg", "RSA", "-validity", "2",
    ], check=True, stdout=subprocess.DEVNULL)
    apk = work / "NL3DBinaryPreview.apk"
    subprocess.run([
        str(build_tools / "apksigner"), "sign", "--ks", str(keystore),
        "--ks-pass", "pass:android", "--out", str(apk), str(aligned),
    ], check=True)
    subprocess.run([adb, "install", "-r", str(apk)], check=True)

    cases = [(s, "view") for s in samples] + [
        ("two_parts.obj", "controls"),
        ("two_parts.obj", "cancelReopen"),
        ("two_parts.obj", "activity"),
        ("two_parts.obj", "uri"),
        ("two_parts.obj", "delete"),
        ("two_parts.obj", "invalid"),
    ]
    if args.modes:
        wanted = set(args.modes.split(","))
        cases = [(s, m) for s, m in cases if m in wanted]

    results = []
    try:
        for sample, mode in cases:
            subprocess.run([adb, "shell", "am", "force-stop", identifier], check=True)
            subprocess.run([adb, "shell", "run-as", identifier, "rm", "-f", "files/result.json", "files/preview.png", "files/reset.png"], check=True)
            subprocess.run([adb, "logcat", "-c"], check=True)
            subprocess.run([
                adb, "shell", "am", "start", "-W", "-n", identifier + "/.BinaryPreviewHost",
                "--es", "mode", mode, "--es", "sample", sample,
            ], check=True, stdout=subprocess.DEVNULL)
            deadline = time.monotonic() + 60
            res = None
            while time.monotonic() < deadline:
                read = subprocess.run([adb, "shell", "run-as", identifier, "cat", "files/result.json"], capture_output=True, text=True)
                if read.returncode == 0 and read.stdout.strip():
                    res = json.loads(read.stdout)
                    break
                time.sleep(0.3)
            if res is None:
                logcat = subprocess.run([adb, "logcat", "-d"], capture_output=True, text=True).stdout[-4000:]
                res = {"ok": False, "error": "Timed out waiting for result.json", "logcatTail": logcat}
            entry = {"sample": sample, "mode": mode, "minify": args.minify, **res}
            results.append(entry)
            print(json.dumps(entry, ensure_ascii=False), flush=True)
            assert entry["ok"], entry
    finally:
        subprocess.run([adb, "uninstall", identifier], capture_output=True)

    report = {
        "aarSha256": hashlib.sha256(aar_path.read_bytes()).hexdigest(),
        "minify": args.minify,
        "cases": results,
    }
    (work / "results.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
