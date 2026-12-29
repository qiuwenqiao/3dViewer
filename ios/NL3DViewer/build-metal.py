"""Compile NL3DViewer Metal shaders into NL3DViewer.metallib for iphoneos or iphonesimulator."""
import argparse
import pathlib
import subprocess


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sdk", choices=["iphoneos", "iphonesimulator"], required=True)
    parser.add_argument("--output", required=True, type=pathlib.Path)
    args = parser.parse_args()

    root = pathlib.Path(__file__).resolve().parent
    shader = root / "Native" / "display.metal"
    args.output.mkdir(parents=True, exist_ok=True)
    air = args.output / "display.air"
    metallib = args.output / "NL3DViewer.metallib"

    min_flag = "-mios-version-min=15.0" if args.sdk == "iphoneos" else "-mios-simulator-version-min=15.0"
    subprocess.run(
        ["xcrun", "--sdk", args.sdk, "metal", "-c", min_flag, "-O2", str(shader), "-o", str(air)],
        check=True,
    )
    subprocess.run(
        ["xcrun", "--sdk", args.sdk, "metallib", str(air), "-o", str(metallib)],
        check=True,
    )
    air.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
