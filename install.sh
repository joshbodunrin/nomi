#!/bin/sh
# Install nomi from this repository's release downloads.
#
# Tested against the 1.0.0, 1.0.1 and 1.0.2 releases (1.0.3: macOS amd64 only) on macOS amd64, Alpine and Debian amd64, and Debian
# arm64 under emulation; with curl, and on Alpine with only BusyBox wget. NOMI_REPO and NOMI_VERSION can be set in the
# environment to install another release.
#
# What it does: works out your OS (macOS or Linux) and CPU (amd64 or arm64), downloads
# the matching nomi-<version>-<os>-<arch>.tar.gz and the release's SHA256SUMS, checks
# the archive against its checksum, and runs the archive's own install.sh, which copies
# `nomi` and `nomi-receiver` into one folder.
#
# What it does not do: no sudo, no PATH or shell changes, no background service.
#
#   sh install.sh                 # installs into ~/.local/bin
#   sh install.sh /absolute/dir   # or any absolute folder
#
# The unpacked download (skills, docs, Python SDK wheel, licences) is kept in
# ~/.local/share/nomi/<archive name>, or in NOMI_DOWNLOAD_DIR if you set it, and
# `current` beside it links to the newest one.
set -eu
umask 077

NOMI_REPO=${NOMI_REPO:-"https://github.com/joshbodunrin/nomi"}
NOMI_VERSION=${NOMI_VERSION:-"1.0.3"}

fail() {
  echo "nomi install: $*" >&2
  exit 1
}

destination=${1:-"$HOME/.local/bin"}
case "$destination" in
  /*) ;;
  *) fail "the install folder must be an absolute path" ;;
esac

case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) fail "nomi runs on macOS and Linux; this system is $(uname -s)" ;;
esac

case "$(uname -m)" in
  x86_64|amd64) arch=amd64 ;;
  arm64|aarch64) arch=arm64 ;;
  *) fail "no download for this CPU ($(uname -m)); there are amd64 and arm64 builds" ;;
esac
# A shell running under Rosetta on Apple silicon reports x86_64; prefer the native build.
if [ "$os" = darwin ] && [ "$arch" = amd64 ] &&
  [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ]; then
  arch=arm64
fi

name="nomi-$NOMI_VERSION-$os-$arch"
archive="$name.tar.gz"
base="$NOMI_REPO/releases/download/v$NOMI_VERSION"

work=$(mktemp -d "${TMPDIR:-/tmp}/nomi-install.XXXXXX")
trap 'rm -rf "$work"' EXIT HUP INT TERM

download() {
  if command -v curl >/dev/null 2>&1; then
    curl --proto '=https' --tlsv1.2 -fsSL -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    # BusyBox wget (Alpine) has no --https-only; every address here is https already.
    if wget --help 2>&1 | grep -q -- '--https-only'; then
      wget --https-only -q -O "$2" "$1"
    else
      wget -q -O "$2" "$1"
    fi
  else
    fail "needs curl or wget"
  fi
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    fail "needs sha256sum or shasum to check the download"
  fi
}

echo "Downloading $archive"
download "$base/$archive" "$work/$archive" || fail "could not download $base/$archive"
download "$base/SHA256SUMS" "$work/SHA256SUMS" || fail "could not download $base/SHA256SUMS"

expected=$(awk -v f="$archive" '$2 == f { print $1 }' "$work/SHA256SUMS")
[ -n "$expected" ] || fail "SHA256SUMS has no line for $archive"
actual=$(sha256 "$work/$archive")
[ "$expected" = "$actual" ] || fail "checksum mismatch for $archive; nothing was installed"
echo "Checksum OK"

tar -xzf "$work/$archive" -C "$work"
[ -f "$work/$name/install.sh" ] || fail "the archive does not hold $name/install.sh"

keep_root=${NOMI_DOWNLOAD_DIR:-"$HOME/.local/share/nomi"}
mkdir -p "$keep_root"
rm -rf "${keep_root:?}/$name"
mv "$work/$name" "$keep_root/$name"
# A fixed name for the newest download, so docs and the skills can point at one place.
if [ -L "$keep_root/current" ] || [ ! -e "$keep_root/current" ]; then
  rm -f "$keep_root/current"
  ln -s "$name" "$keep_root/current"
fi

sh "$keep_root/$name/install.sh" "$destination"

echo
echo "The skills, the docs and the Python SDK wheel are in $keep_root/current"
case ":$PATH:" in
  *":$destination:"*) ;;
  *) echo "$destination is not on your PATH; add it, or run $destination/nomi" ;;
esac
echo "Next: nomi init, then see $keep_root/current/docs/getting-started.md"
