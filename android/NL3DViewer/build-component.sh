#!/bin/sh
# Build the shared Rust 3D engine, C++ JNI bridge, and OpenGL ES 3.0 AAR (arm64-v8a, armeabi-v7a, x86_64).
# Zero WebView, HTML, JS, or WASM is packaged.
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

V3D_ANDROID_SDK=${ANDROID_SDK_ROOT:-${ANDROID_HOME:-"$HOME/Library/Android/sdk"}}
V3D_ANDROID_PLATFORM=${V3D_ANDROID_PLATFORM:-android-33}
V3D_ANDROID_JAR="$V3D_ANDROID_SDK/platforms/$V3D_ANDROID_PLATFORM/android.jar"
V3D_NDK=${ANDROID_NDK_HOME:-"$V3D_ANDROID_SDK/ndk/30.0.16248370"}
V3D_NDK_BIN="$V3D_NDK/toolchains/llvm/prebuilt/darwin-x86_64/bin"
if [ "$(uname -s)" = Linux ]; then
    V3D_NDK_BIN="$V3D_NDK/toolchains/llvm/prebuilt/linux-x86_64/bin"
fi

for V3D_TOOL in javac jar python3 cargo rustup; do
    command -v "$V3D_TOOL" >/dev/null 2>&1 || { printf 'Missing build tool: %s\n' "$V3D_TOOL" >&2; exit 1; }
done
test -f "$V3D_ANDROID_JAR" || { printf 'Missing Android SDK jar: %s\n' "$V3D_ANDROID_JAR" >&2; exit 1; }
test -x "$V3D_NDK_BIN/clang++" || { printf 'Missing Android NDK: %s\n' "$V3D_NDK" >&2; exit 1; }
for V3D_TARGET in aarch64-linux-android armv7-linux-androideabi x86_64-linux-android; do
    rustup target list --installed | grep -qx "$V3D_TARGET" || { printf 'Missing Rust target: %s\n' "$V3D_TARGET" >&2; exit 1; }
done

mkdir -p "$V3D_ROOT/Build"
V3D_STAGE=$(mktemp -d "$V3D_ROOT/Build/.native-stage.XXXXXX")
trap 'rm -rf "$V3D_STAGE"' EXIT HUP INT TERM
mkdir -p "$V3D_STAGE/classes" "$V3D_STAGE/aar/assets/NL3DViewer" "$V3D_STAGE/aar/jni"

python3 "$V3D_ROOT/build-shaders.py" --output "$V3D_STAGE/aar/assets/NL3DViewer"

for V3D_ABI in arm64-v8a armeabi-v7a x86_64; do
    case "$V3D_ABI" in
        arm64-v8a)
            V3D_RUST_TARGET=aarch64-linux-android
            V3D_CLANG_TARGET=aarch64-linux-android
            V3D_CARGO_LINKER=CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER
            V3D_CC_ENV=CC_aarch64_linux_android
            V3D_AR_ENV=AR_aarch64_linux_android
            ;;
        armeabi-v7a)
            V3D_RUST_TARGET=armv7-linux-androideabi
            V3D_CLANG_TARGET=armv7a-linux-androideabi
            V3D_CARGO_LINKER=CARGO_TARGET_ARMV7_LINUX_ANDROIDEABI_LINKER
            V3D_CC_ENV=CC_armv7_linux_androideabi
            V3D_AR_ENV=AR_armv7_linux_androideabi
            ;;
        x86_64)
            V3D_RUST_TARGET=x86_64-linux-android
            V3D_CLANG_TARGET=x86_64-linux-android
            V3D_CARGO_LINKER=CARGO_TARGET_X86_64_LINUX_ANDROID_LINKER
            V3D_CC_ENV=CC_x86_64_linux_android
            V3D_AR_ENV=AR_x86_64_linux_android
            ;;
    esac
    V3D_CLANG="$V3D_NDK_BIN/${V3D_CLANG_TARGET}26-clang"
    V3D_CLANGXX="$V3D_NDK_BIN/${V3D_CLANG_TARGET}26-clang++"
    V3D_AR="$V3D_NDK_BIN/llvm-ar"

    (cd "$V3D_SOURCE_ROOT" && env \
        "$V3D_CARGO_LINKER=$V3D_CLANG" \
        "$V3D_CC_ENV=$V3D_CLANG" \
        "$V3D_AR_ENV=$V3D_AR" \
        cargo build --manifest-path "$V3D_FFI_MANIFEST" --offline --locked --release --target "$V3D_RUST_TARGET")

    mkdir -p "$V3D_STAGE/aar/jni/$V3D_ABI"
    "$V3D_CLANGXX" -std=c++17 -shared -fPIC -O2 -Wall -Wextra -fvisibility=hidden -static-libstdc++ \
        -I "$V3D_FFI_INCLUDE" \
        -Wl,--gc-sections -Wl,--exclude-libs,ALL \
        -Wl,-z,max-page-size=16384 -Wl,-z,common-page-size=16384 -Wl,--no-undefined \
        "$V3D_ROOT/Native/NativeBridge.cpp" \
        "$V3D_FFI_TARGET_DIR/$V3D_RUST_TARGET/release/libmodel3d_ffi.a" \
        -lGLESv3 -lEGL -landroid -llog -ldl -lm \
        -o "$V3D_STAGE/aar/jni/$V3D_ABI/libnl3dviewer.so"
    "$V3D_NDK_BIN/llvm-strip" --strip-unneeded "$V3D_STAGE/aar/jni/$V3D_ABI/libnl3dviewer.so"
done

(cd "$V3D_ROOT/src" && find . -name '*.java' -print > "$V3D_STAGE/sources.txt" && \
    javac --release 8 -classpath "$V3D_ANDROID_JAR" -d "$V3D_STAGE/classes" @"$V3D_STAGE/sources.txt")
jar cf "$V3D_STAGE/aar/classes.jar" -C "$V3D_STAGE/classes" .
cp "$V3D_ROOT/AndroidManifest.xml" "$V3D_STAGE/aar/AndroidManifest.xml"
cp "$V3D_ROOT/consumer-rules.pro" "$V3D_STAGE/aar/proguard.txt"
cp "$V3D_SOURCE_ROOT/LICENSE.md" "$V3D_STAGE/aar/assets/NL3DViewer/LICENSE.md"
cp "$V3D_ROOT/UPSTREAM.md" "$V3D_STAGE/aar/assets/NL3DViewer/UPSTREAM.md"

V3D_SOURCE_REVISION=$(git -C "$V3D_SOURCE_ROOT" rev-parse HEAD)
V3D_SOURCE_DIRTY=false
if [ -n "$(git -C "$V3D_SOURCE_ROOT" status --porcelain)" ]; then V3D_SOURCE_DIRTY=true; fi
cat > "$V3D_STAGE/aar/assets/NL3DViewer/BuildInfo.json" <<EOF
{"sourceRevision":"$V3D_SOURCE_REVISION","componentVersion":"1.0.0","engine":"Rust + OpenGL ES 3.0","includesLocalChanges":$V3D_SOURCE_DIRTY,"builtAtUTC":"$(date -u '+%Y-%m-%dT%H:%M:%SZ')","minimumAndroidApi":26}
EOF

rm -f "$V3D_ROOT/Build/NL3DViewer.aar"
(cd "$V3D_STAGE/aar" && jar cf "$V3D_ROOT/Build/NL3DViewer.aar" .)
printf 'Built: %s/Build/NL3DViewer.aar\n' "$V3D_ROOT"
