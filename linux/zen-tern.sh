#!/usr/bin/env bash
# Tern for Zen launcher.
APP="$HOME/.local/opt/zen-tern"
PROFILE="${TERN_PROFILE:-$HOME/.local/share/zen-tern/profile}"

ram() {
  local main="" p pids queue kids pss swp name tp=0 ts=0 ratio
  for p in $(pgrep -u "$(id -u)" -f "^$APP/zen" || true); do
    # The main process is the one whose parent is not one of ours.
    if ! tr '\0' ' ' <"/proc/$(awk '/^PPid/{print $2}' "/proc/$p/status")/cmdline" 2>/dev/null | grep -q "^$APP/zen"; then
      main="$main $p"
    fi
  done
  [ -n "$main" ] || { echo "Zen (Tern) is not running."; exit 1; }
  pids="$main"; queue="$main"
  while [ -n "$queue" ]; do
    kids=""
    for p in $queue; do kids="$kids $(pgrep -P "$p" | tr '\n' ' ')"; done
    kids="$(echo $kids)"; pids="$pids $kids"; queue="$kids"
  done
  printf '%8s %8s  %s\n' "RAM MB" "cold MB" "process"
  for p in $pids; do
    read -r pss swp < <(awk '/^Pss:/{a=$2} /^SwapPss:/{b=$2} END{print a+0, b+0}' "/proc/$p/smaps_rollup" 2>/dev/null) || continue
    [ "${pss:-0}" -gt 0 ] || continue
    name=$(tr '\0' '\n' <"/proc/$p/cmdline" | tail -n 1 | awk '{print $NF}')
    case " $main " in *" $p "*) name="main" ;; esac
    printf '%8d %8d  %s (%s)\n' $((pss / 1024)) $((swp / 1024)) "$name" "$p"
    tp=$((tp + pss)); ts=$((ts + swp))
  done
  # How small does zram make the cold part? (percent of its real size)
  ratio=$(cat /sys/block/zram*/mm_stat 2>/dev/null | awk '{o+=$1; u+=$3} END{print (o>0) ? int(u*100/o) : 100}')
  printf '\nIn RAM now:            %5d MB\n' $((tp / 1024))
  printf 'Cold, compressed:      %5d MB (takes about %d MB)\n' $((ts / 1024)) $((ts * ratio / 100 / 1024))
  printf 'Real total cost:       %5d MB\n' $(((tp + ts * ratio / 100) / 1024))
}

case "${1:-}" in --ram) ram; exit ;; esac
mkdir -p "$PROFILE"
export MOZ_CRASHREPORTER_DISABLE=1
cmd=("$APP/zen" --name zen-tern --class zen-tern --profile "$PROFILE" "$@")

# The squeezer needs zram swap and a private systemd scope. Without them, or
# with ZEN_TERN_SQUEEZE=0, Zen starts the normal way.
if [ "${ZEN_TERN_SQUEEZE:-1}" != 0 ] && grep -q '^/dev/zram' /proc/swaps \
   && command -v python3 >/dev/null && systemd-run --user --scope --quiet true 2>/dev/null; then
  exec systemd-run --user --scope --quiet --collect -p MemoryAccounting=yes \
    python3 "$APP/tern/squeeze.py" "${cmd[@]}"
fi
exec "${cmd[@]}"
