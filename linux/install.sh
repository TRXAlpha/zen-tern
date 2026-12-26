#!/usr/bin/env bash
# Tern for Zen, 64-bit Linux. No root needed. A Zen you already have is not touched.
#   ./install.sh                     install, or update the Tern files
#   ./install.sh --from FILE         use a Zen .tar.xz you downloaded yourself
#   ./install.sh --uninstall         remove (asks before touching your profile)
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP="$HOME/.local/opt/zen-tern"
BIN="$HOME/.local/bin"
DATA="$HOME/.local/share"
ASSET="zen.linux-x86_64.tar.xz"
say() { printf '\033[1m%s\033[0m\n' "$*"; }
die() { echo "Error: $*" >&2; exit 1; }
[ -n "${HOME:-}" ] && [ "$HOME" != / ] || die "HOME is not set."
if pgrep -u "$(id -u)" -f "^$APP/zen" >/dev/null; then die "close Zen (Tern) first."; fi

if [ "${1:-}" = "--uninstall" ]; then
  if [ -f "$APP/tern.cfg" ] && [ -f "$APP/libxul.so" ]; then rm -rf -- "${APP:?}"; fi
  rm -f "$BIN/zen-tern" "$DATA/applications/zen-tern.desktop" "$DATA/icons/hicolor/scalable/apps/zen-tern.svg"
  if [ -d "$DATA/zen-tern" ]; then
    read -r -p "Also delete its profile (tabs, passwords, history)? [y/N] " a
    case "$a" in y|Y) rm -rf -- "${DATA:?}/zen-tern" ;; esac
  fi
  say "Removed."; exit 0
fi

[ "$(uname -s)-$(uname -m)" = "Linux-x86_64" ] || die "this installer is for 64-bit Intel/AMD Linux."
for c in curl tar xz sha256sum python3; do command -v "$c" >/dev/null || die "missing '$c'"; done

if [ ! -x "$APP/zen" ]; then
  TMP="$(mktemp -d)"; trap 'rm -rf -- "$TMP"' EXIT
  if [ "${1:-}" = "--from" ]; then
    SRC="${2:?give the file}"; [ -f "$SRC" ] || die "no such file: $SRC"
  else
    INFO="$(curl -fsS https://api.github.com/repos/zen-browser/desktop/releases/latest | python3 -c '
import json, sys
r = json.load(sys.stdin)
a = next(a for a in r["assets"] if a["name"] == sys.argv[1])
print(r["tag_name"], a["browser_download_url"], (a.get("digest") or "").removeprefix("sha256:"))' "$ASSET")" \
      || die "could not read Zen's release list. Download $ASSET yourself and use --from."
    read -r V URL SUM <<<"$INFO"
    [[ "$URL" == https://github.com/zen-browser/desktop/releases/download/* ]] || die "unexpected download address."
    [ -n "$SUM" ] || die "GitHub gave no checksum for this release."
    say "Downloading Zen $V"
    SRC="$TMP/zen.tar.xz"
    curl -fL --progress-bar -o "$SRC" "$URL"
    echo "$SUM  $SRC" | sha256sum -c --quiet || die "checksum mismatch. Nothing was installed."
  fi
  mkdir "$TMP/x"; tar -xJf "$SRC" -C "$TMP/x"
  [ -x "$TMP/x/zen/zen" ] || die "this archive does not contain Zen."
  mkdir -p "$(dirname "$APP")"; mv "$TMP/x/zen" "$APP"
fi

say "Adding Tern"
cp -r "$HERE/../overlay/." "$APP/"
install -m 755 "$HERE/squeeze.py" "$APP/tern/squeeze.py"
mkdir -p "$BIN" "$DATA/applications" "$DATA/icons/hicolor/scalable/apps" "$DATA/zen-tern"
install -m 755 "$HERE/zen-tern.sh" "$BIN/zen-tern"
cp "$HERE/../overlay/tern/icon.svg" "$DATA/icons/hicolor/scalable/apps/zen-tern.svg"
cat > "$DATA/applications/zen-tern.desktop" <<D
[Desktop Entry]
Type=Application
Name=Zen (Tern)
Comment=Zen with fast downloads and lower memory use
Exec=$BIN/zen-tern %u
Icon=zen-tern
Terminal=false
Categories=Network;WebBrowser;
MimeType=text/html;x-scheme-handler/http;x-scheme-handler/https;
StartupWMClass=zen-tern
StartupNotify=true
D
command -v update-desktop-database >/dev/null && update-desktop-database "$DATA/applications" 2>/dev/null || true
say "Done. Open \"Zen (Tern)\" from the app menu, or run: $BIN/zen-tern"

if ! grep -q '^/dev/zram' /proc/swaps; then
  echo; echo "For the big memory savings, turn on compressed RAM once:"
  echo "  sudo '$HERE/zram-setup.sh'"
  echo "Then restart Zen (Tern). Without it, Zen runs normally but uses more memory."
fi

# Ubuntu 23.10+ blocks the browser sandbox for programs it does not know.
if [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = 1 ] && [ ! -e /etc/apparmor.d/zen-tern ]; then
  P="$DATA/zen-tern/apparmor-zen-tern"
  cat > "$P" <<A
abi <abi/4.0>,
include <tunables/global>
profile zen-tern $APP/{zen,zen-bin} flags=(unconfined) {
  userns,
}
A
  echo; echo "One more step. Ubuntu weakens the page sandbox of browsers it does not know."
  echo "To give this one the full sandbox, run this once:"
  echo "  sudo cp '$P' /etc/apparmor.d/zen-tern && sudo apparmor_parser -r /etc/apparmor.d/zen-tern"
fi
