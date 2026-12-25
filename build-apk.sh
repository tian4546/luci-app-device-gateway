#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
BUILDROOT="${1:-${OPENWRT_BUILDROOT:-}}"
OUTDIR="${2:-$ROOT/dist}"

[ -n "$BUILDROOT" ] || {
	printf '%s\n' 'Usage: ./build-apk.sh /path/to/openwrt-25.12-buildroot [output-dir]' >&2
	exit 2
}
[ -f "$BUILDROOT/feeds/luci/luci.mk" ] || {
	printf '%s\n' 'Buildroot does not contain feeds/luci/luci.mk; prepare the 25.12 LuCI feed first.' >&2
	exit 1
}
[ -f "$BUILDROOT/.config" ] || {
	printf '%s\n' 'Buildroot is not configured; create a target .config before building.' >&2
	exit 1
}
grep -qx 'CONFIG_USE_APK=y' "$BUILDROOT/.config" || {
	printf '%s\n' 'The selected Buildroot configuration does not use APK.' >&2
	exit 1
}
grep -qx 'CONFIG_TARGET_x86_64=y' "$BUILDROOT/.config" || {
	printf '%s\n' 'The selected Buildroot target is not x86_64.' >&2
	exit 1
}

PACKAGE_DIR="$BUILDROOT/package/luci-app-device-gateway"
if [ -e "$PACKAGE_DIR" ] && [ "$(cd "$PACKAGE_DIR" 2>/dev/null && pwd -P)" != "$(cd "$ROOT" && pwd -P)" ]; then
	printf '%s\n' "Refusing to replace existing package path: $PACKAGE_DIR" >&2
	exit 1
fi
if [ ! -e "$PACKAGE_DIR" ]; then
	ln -s "$ROOT" "$PACKAGE_DIR"
fi

make -C "$BUILDROOT" package/luci-app-device-gateway/compile V=s
mkdir -p "$OUTDIR"
set -- "$BUILDROOT"/bin/packages/*/luci/luci-app-device-gateway_*_all.apk
[ -f "$1" ] || {
	printf '%s\n' 'Package compile completed, but the expected APK was not found.' >&2
	exit 1
}
cp -p "$1" "$OUTDIR/"
printf '%s\n' "$OUTDIR/$(basename "$1")"
