#!/bin/sh
set -eu
V3D_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ "$#" -ne 1 ]; then
    printf 'Usage: sh android/NL3DViewer/install-component.sh /path/to/android-app-module\n' >&2
    exit 1
fi
V3D_APP_MODULE=$(CDPATH= cd -- "$1" && pwd)
if [ ! -f "$V3D_APP_MODULE/build.gradle" ] && [ ! -f "$V3D_APP_MODULE/build.gradle.kts" ]; then
    printf 'Expected an Android module containing build.gradle or build.gradle.kts.\n' >&2
    exit 1
fi
test -f "$V3D_ROOT/Build/NL3DViewer.aar"
mkdir -p "$V3D_APP_MODULE/libs"
V3D_STAGE=$(mktemp "$V3D_APP_MODULE/libs/.nl3d.XXXXXX")
trap 'rm -f "$V3D_STAGE"' EXIT HUP INT TERM
cp "$V3D_ROOT/Build/NL3DViewer.aar" "$V3D_STAGE"
mv "$V3D_STAGE" "$V3D_APP_MODULE/libs/NL3DViewer.aar"
printf 'Installed: %s/libs/NL3DViewer.aar\n' "$V3D_APP_MODULE"
