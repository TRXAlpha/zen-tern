#!/usr/bin/env bash
# Turns on compressed RAM swap (zram) at every boot. Run with sudo.
#   sudo ./zram-setup.sh            on
#   sudo ./zram-setup.sh --remove   off
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run this with sudo." >&2; exit 1; }
UNIT=/etc/systemd/system/zen-tern-zram.service
RUN=/usr/local/sbin/zen-tern-zram
if [ "${1:-}" = "--remove" ]; then
  systemctl disable --now zen-tern-zram.service 2>/dev/null || true
  rm -f "$UNIT" "$RUN"; systemctl daemon-reload
  echo "zram removed."; exit 0
fi
if grep -q '^/dev/zram' /proc/swaps && [ ! -e "$UNIT" ]; then echo "zram swap is already on. Nothing to do."; exit 0; fi
modprobe zram 2>/dev/null || { echo "This kernel has no zram module. Try: sudo apt install linux-modules-extra-$(uname -r)" >&2; exit 1; }
cat > "$RUN" <<'S'
#!/bin/sh
# Half of the RAM, 8 GB at most. Uses real memory only for what it holds.
set -eu
STATE=/run/zen-tern-zram
if [ "$1" = stop ]; then
  [ -f "$STATE" ] || exit 0
  d=$(cat "$STATE"); swapoff "$d"; zramctl --reset "$d"; rm -f "$STATE"; exit 0
fi
modprobe zram
kb=$(awk '/^MemTotal/{k=int($2/2); print (k>8388608)?8388608:k}' /proc/meminfo)
d=$(zramctl --find --size "${kb}KiB" --algorithm zstd) || d=$(zramctl --find --size "${kb}KiB")
mkswap "$d" >/dev/null
swapon --priority 100 "$d"
echo "$d" > "$STATE"
S
chmod 755 "$RUN"
cat > "$UNIT" <<U
[Unit]
Description=Compressed RAM swap for Zen (Tern)
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$RUN start
ExecStop=$RUN stop
[Install]
WantedBy=multi-user.target
U
systemctl daemon-reload
systemctl enable --now zen-tern-zram.service
zramctl
