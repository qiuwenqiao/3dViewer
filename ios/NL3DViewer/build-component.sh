#!/bin/sh
# Build native Rust + Metal NL3DViewer.xcframework slices (iphoneos arm64 + iphonesimulator arm64/x86_64).
# Zero WebKit, JavaScriptCore, HTML, JS, or WASM is linked or packaged.
set -eu

V3D_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
V3D_SOURCE_ROOT=$(CDPATH= cd -- "$V3D_ROOT/../.." && pwd)
V3D_FFI_MANIFEST="$V3D_SOURCE_ROOT/crates/model3d-ffi/Cargo.toml"
V3D_FFI_TARGET_DIR="$V3D_SOURCE_ROOT/crates/model3d-ffi/target"
V3D_FFI_INCLUDE="$V3D_SOURCE_ROOT/crates/model3d-ffi/include"

V3D_TOOLCHAIN_DIR=${V3D_TOOLCHAIN_DIR:-"$HOME/.cache/dxfviewer-toolchain"}
if [ -x "$V3D_TOOLCHAIN_DIR/cargo/bin/cargo" ]; then
    export RUSTUP_HOME="$V3D_TOOLCHAIN_DIR/rustup"
    export CARGO_HOME="$V3D_TOOLCHAIN_DIR/cargo"
    export PATH="$CARGO_HOME/bin:$PATH"
fi

for V3D_TOOL in cargo rustup python3 xcrun xcodebuild otool; do
    command -v "$V3D_TOOL" >/dev/null 2>&1 || { printf 'Missing build tool: %s\n' "$V3D_TOOL" >&2; exit 1; }
done
for V3D_TARGET in aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios; do
    rustup target list --installed | grep -qx "$V3D_TARGET" || { printf 'Missing Rust target: %s\n' "$V3D_TARGET" >&2; exit 1; }
done

mkdir -p "$V3D_ROOT/Build"
V3D_SOURCE_REVISION=$(git -C "$V3D_SOURCE_ROOT" rev-parse HEAD)
V3D_SOURCE_DIRTY=false
if [ -n "$(git -C "$V3D_SOURCE_ROOT" status --porcelain)" ]; then V3D_SOURCE_DIRTY=true; fi

v3d_build_framework() {
    V3D_SDK=$1; V3D_PLATFORM=$2; V3D_ARCHS=$3
    V3D_SLICE_ROOT="$V3D_ROOT/Build/$V3D_SDK-native"
    V3D_FRAMEWORK="$V3D_SLICE_ROOT/NL3DViewer.framework"
    rm -rf "$V3D_SLICE_ROOT"
    mkdir -p "$V3D_FRAMEWORK/Headers" "$V3D_FRAMEWORK/Modules"
    V3D_SYSROOT=$(xcrun --sdk "$V3D_SDK" --show-sdk-path)
    python3 "$V3D_ROOT/build-metal.py" --sdk "$V3D_SDK" --output "$V3D_FRAMEWORK"

    for V3D_ARCH in $V3D_ARCHS; do
        V3D_APPLE_TARGET="$V3D_ARCH-apple-ios15.0"
        if [ "$V3D_SDK" = iphoneos ]; then
            V3D_RUST_TARGET=aarch64-apple-ios
        elif [ "$V3D_ARCH" = arm64 ]; then
            V3D_RUST_TARGET=aarch64-apple-ios-sim
            V3D_APPLE_TARGET="$V3D_APPLE_TARGET-simulator"
        else
            V3D_RUST_TARGET=x86_64-apple-ios
            V3D_APPLE_TARGET="$V3D_APPLE_TARGET-simulator"
        fi
        (cd "$V3D_SOURCE_ROOT" && IPHONEOS_DEPLOYMENT_TARGET=15.0 cargo build --manifest-path "$V3D_FFI_MANIFEST" --offline --locked --release --target "$V3D_RUST_TARGET")
        xcrun --sdk "$V3D_SDK" clang -dynamiclib -fobjc-arc -fmodules -O2 \
            -target "$V3D_APPLE_TARGET" -isysroot "$V3D_SYSROOT" \
            -I "$V3D_FFI_INCLUDE" \
            -framework Foundation -framework UIKit -framework Metal -framework MetalKit \
            -framework QuartzCore -framework CoreGraphics -framework ImageIO \
            -lc++ -Wl,-dead_strip \
            -Wl,-exported_symbol,'_OBJC_CLASS_$_NL3DViewerController' \
            -Wl,-exported_symbol,'_OBJC_METACLASS_$_NL3DViewerController' \
            -install_name @rpath/NL3DViewer.framework/NL3DViewer \
            "$V3D_ROOT/NL3DViewerController.m" \
            "$V3D_ROOT/Native/NL3DNativeDocument.m" \
            "$V3D_ROOT/Native/NL3DMetalView.m" \
            "$V3D_FFI_TARGET_DIR/$V3D_RUST_TARGET/release/libmodel3d_ffi.a" \
            -o "$V3D_SLICE_ROOT/NL3DViewer-$V3D_ARCH"
        xcrun strip -x "$V3D_SLICE_ROOT/NL3DViewer-$V3D_ARCH"

        # Guardrail: native component must never link WebKit or JavaScriptCore.
        if otool -L "$V3D_SLICE_ROOT/NL3DViewer-$V3D_ARCH" | grep -Eq 'WebKit|JavaScriptCore'; then
            printf 'ERROR: NL3DViewer linked WebKit or JavaScriptCore!\n' >&2
            exit 1
        fi
    done

    if [ "$V3D_SDK" = iphonesimulator ]; then
        xcrun lipo -create "$V3D_SLICE_ROOT/NL3DViewer-arm64" "$V3D_SLICE_ROOT/NL3DViewer-x86_64" -output "$V3D_FRAMEWORK/NL3DViewer"
    else
        cp "$V3D_SLICE_ROOT/NL3DViewer-arm64" "$V3D_FRAMEWORK/NL3DViewer"
    fi

    cp "$V3D_ROOT/NL3DViewer.h" "$V3D_ROOT/NL3DViewerController.h" "$V3D_FRAMEWORK/Headers/"
    cp "$V3D_ROOT/PrivacyInfo.xcprivacy" "$V3D_FRAMEWORK/PrivacyInfo.xcprivacy"
    cp "$V3D_SOURCE_ROOT/LICENSE.md" "$V3D_FRAMEWORK/LICENSE.md"
    cp "$V3D_ROOT/UPSTREAM.md" "$V3D_FRAMEWORK/UPSTREAM.md"
    printf 'framework module NL3DViewer { umbrella header "NL3DViewer.h" export * module * { export * } }\n' > "$V3D_FRAMEWORK/Modules/module.modulemap"

    cat > "$V3D_FRAMEWORK/BuildInfo.json" <<INFO
{"sourceRevision":"$V3D_SOURCE_REVISION","componentVersion":"1.0.0","engine":"Rust + Metal","includesLocalChanges":$V3D_SOURCE_DIRTY,"builtAtUTC":"$(date -u '+%Y-%m-%dT%H:%M:%SZ')","minimumIOSVersion":"15.0"}
INFO

    cat > "$V3D_FRAMEWORK/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
    <key>CFBundleDevelopmentRegion</key><string>en</string>
    <key>CFBundleExecutable</key><string>NL3DViewer</string>
    <key>CFBundleIdentifier</key><string>com.itensoft.NL3DViewer</string>
    <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
    <key>CFBundleName</key><string>NL3DViewer</string>
    <key>CFBundlePackageType</key><string>FMWK</string>
    <key>CFBundleShortVersionString</key><string>1.0.0</string>
    <key>CFBundleVersion</key><string>1</string>
    <key>MinimumOSVersion</key><string>15.0</string>
    <key>CFBundleSupportedPlatforms</key><array><string>$V3D_PLATFORM</string></array>
</dict></plist>
PLIST
}

v3d_build_framework iphoneos iPhoneOS "arm64"
v3d_build_framework iphonesimulator iPhoneSimulator "arm64 x86_64"

rm -rf "$V3D_ROOT/Build/NL3DViewer.xcframework" "$V3D_ROOT/Build/NL3DViewer.xcframework.zip"
xcodebuild -create-xcframework \
    -framework "$V3D_ROOT/Build/iphoneos-native/NL3DViewer.framework" \
    -framework "$V3D_ROOT/Build/iphonesimulator-native/NL3DViewer.framework" \
    -output "$V3D_ROOT/Build/NL3DViewer.xcframework"

ditto -c -k --sequesterRsrc --keepParent "$V3D_ROOT/Build/NL3DViewer.xcframework" "$V3D_ROOT/Build/NL3DViewer.xcframework.zip"
printf 'Built: %s/Build/NL3DViewer.xcframework\n' "$V3D_ROOT"
