#!/bin/sh
set -eu
V3D_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ "$#" -ne 1 ]; then
    printf 'Usage: sh ios/NL3DViewer/install-component.sh /path/to/MobileApp\n' >&2
    exit 1
fi
V3D_APP_ROOT=$(CDPATH= cd -- "$1" && pwd)
test -d "$V3D_APP_ROOT"
test -f "$V3D_ROOT/Build/NL3DViewer.xcframework/Info.plist"
mkdir -p "$V3D_APP_ROOT/Frameworks"
V3D_STAGE=$(mktemp -d "$V3D_APP_ROOT/Frameworks/.nl3d-component.XXXXXX")
trap 'rm -rf "$V3D_STAGE"' EXIT HUP INT TERM
ditto "$V3D_ROOT/Build/NL3DViewer.xcframework" "$V3D_STAGE/NL3DViewer.xcframework"
rm -rf "$V3D_APP_ROOT/Frameworks/NL3DViewer.xcframework"
mv "$V3D_STAGE/NL3DViewer.xcframework" "$V3D_APP_ROOT/Frameworks/NL3DViewer.xcframework"
printf 'Installed: %s/Frameworks/NL3DViewer.xcframework\n' "$V3D_APP_ROOT"
