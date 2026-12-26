#!/usr/bin/env python3
"""Tern squeezer: start a program, then keep pushing its cold memory into
compressed RAM (zram). Backs off when the program wants pages back.

Runs inside its own systemd scope (cgroup v2), so it can only affect Zen.
It never uses disk swap: browser memory holds passwords.
"""
import os
import signal
import subprocess
import sys
import time

MB = 1048576
TICK = 2.0
BITE = 4 * MB
FLOOR = int(os.environ.get("ZEN_TERN_FLOOR_MB", "150")) * MB
BUSY = 10.0  # MB/s coming back = we took too much


def read(path):
    with open(path) as f:
        return f.read()


class V2:
    """Our own scope, cgroup v2 (normal on Ubuntu 22.04 and later)."""

    def __init__(self):
        rel = next(l[3:] for l in read("/proc/self/cgroup").splitlines() if l.startswith("0::"))
        self.dir = "/sys/fs/cgroup" + rel
        if not self.dir.endswith(".scope") or not os.access(self.dir + "/memory.reclaim", os.W_OK):
            raise OSError("no writable memory.reclaim")

    def current(self):
        return int(read(self.dir + "/memory.current"))

    def swapped(self):
        return int(read(self.dir + "/memory.swap.current"))

    def reclaim(self, n):
        try:
            with open(self.dir + "/memory.reclaim", "w") as f:
                f.write(str(n))
        except OSError:
            pass  # EAGAIN: less than asked was cold. Fine.

    def refaults(self):
        s = dict(l.split() for l in read(self.dir + "/memory.stat").splitlines())
        return int(s.get("workingset_refault_anon", 0))

    def pids(self):
        return {int(p) for p in read(self.dir + "/cgroup.procs").split()}


class V1(V2):
    """Test backend for old cgroup v1 machines."""

    def __init__(self, d):
        self.dir = d

    def current(self):
        return int(read(self.dir + "/memory.usage_in_bytes"))

    def swapped(self):
        return 0

    def reclaim(self, n):
        p = self.dir + "/memory.limit_in_bytes"
        for v in (str(max(self.current() - n, FLOOR)), "-1"):
            try:
                with open(p, "w") as f:
                    f.write(v)
            except OSError:
                pass


def zram_free():
    """Free bytes in zram, or 0 if swap would go to a disk first."""
    best = None
    for line in read("/proc/swaps").splitlines()[1:]:
        name, _, size, used, prio = line.split()
        if best is None or int(prio) > best[0]:
            best = (int(prio), name, (int(size) - int(used)) * 1024)
    return best[2] if best and "/zram" in best[1] else 0


def main():
    if len(sys.argv) < 2:
        sys.exit("usage: squeeze.py PROGRAM [ARGS...]")
    child = subprocess.Popen(sys.argv[1:])
    for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(s, lambda n, _: child.poll() is None and child.send_signal(n))
    try:
        old = os.environ.get("ZEN_TERN_TEST_V1")
        cg = V1(old) if old else V2()
        squeeze(cg, child)
    except (OSError, StopIteration, ValueError):
        pass  # no memory control here: just let the program run
    sys.exit(child.wait())


def squeeze(cg, child):
    me = os.getpid()

    verbose = "ZEN_TERN_DEBUG" in os.environ
    pause, backoff, calm = 15.0, 6.0, 0
    last, t0 = cg.refaults(), time.monotonic()
    while True:
        time.sleep(TICK)
        # Zen restarts itself after an update, so watch the group, not the child.
        if child.poll() is not None and not (cg.pids() - {me}):
            break
        now, r = time.monotonic(), cg.refaults()
        rate = (r - last) * 4096 / MB / (now - t0)
        last, t0 = r, now
        cur, did = cg.current(), 0
        if rate > BUSY:
            pause, backoff, calm = backoff, min(backoff * 2, 24.0), 0
        elif pause > 0:
            pause -= TICK
        elif cur > FLOOR and zram_free() > 256 * MB:
            did = int(min(max(cur * 0.08, 6 * MB), 64 * MB))
            # Small bites with gaps, so video and scrolling never wait long.
            for _ in range(max(1, did // BITE)):
                cg.reclaim(BITE)
                time.sleep(0.06)
            calm += 1
            if calm > 10:
                backoff = 6.0
        if verbose:
            print(f"squeeze: now {cur // MB} MB, back {rate:.1f} MB/s, took {did // MB}, pause {pause:.0f}", file=sys.stderr, flush=True)


if __name__ == "__main__":
    main()
