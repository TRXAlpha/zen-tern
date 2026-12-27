#!/usr/bin/env python3
"""Battery power of plain Zen against Zen (Tern), playing the same 1080p YouTube video.

  python3 linux/compare-battery.py             about 35 minutes, unplugged
  python3 linux/compare-battery.py --dry-run   check this computer, open nothing
  python3 linux/compare-battery.py --check     test the arithmetic

Clean test profiles; your own tabs are not used. Results go to linux/results-battery/.
"""
import json, os, pathlib, shutil, statistics, subprocess, sys, tempfile, threading, time

HERE = pathlib.Path(__file__).resolve().parent
SYS = pathlib.Path(os.environ.get("TERN_POWER_SUPPLY", "/sys/class/power_supply"))
OUT = HERE / "results-battery"
LAUNCH = pathlib.Path.home() / ".local/bin/zen-tern"
ORDER = ["stock", "tern", "tern", "stock", "stock", "tern"]  # so a falling battery favours neither
SAMPLES = int(os.environ.get("TERN_TEST_SAMPLES", "10"))  # 15 s each


def number(path):
    """Read one sysfs number, or None."""
    try:
        return int(path.read_text())
    except (OSError, ValueError):
        return None


def batteries():
    """Laptop batteries, without the ones in a mouse or headset."""
    found = []
    for d in sorted(SYS.glob("*")):
        try:
            if (d / "type").read_text().strip() == "Battery" and (
                not (d / "scope").exists() or (d / "scope").read_text().strip() != "Device"):
                found.append(d)
        except OSError:
            pass
    return found


def watts():
    """Drain of all batteries now, in watts. None when the computer does not say."""
    total, known = 0.0, False
    for d in batteries():
        p = number(d / "power_now")
        if p is None:
            i, v = number(d / "current_now"), number(d / "voltage_now")
            p = i * v / 1e6 if i is not None and v is not None else None
        if p is not None:
            total, known = total + abs(p) / 1e6, True
    return total if known else None


def on_battery():
    """True when at least one battery is draining and none is charging."""
    states = []
    for d in batteries():
        try:
            states.append((d / "status").read_text().strip())
        except OSError:
            pass
    return "Discharging" in states and "Charging" not in states


class Meter(threading.Thread):
    """Reads the drain once a second until stopped."""

    def __init__(self):
        super().__init__(daemon=True)
        self.rows, self.unplugged, self.end = [], True, threading.Event()

    def run(self):
        while not self.end.wait(1):
            w = watts()
            self.unplugged = self.unplugged and on_battery()
            if w is not None:
                self.rows.append((time.time() * 1000, w))

    def average(self, start, stop):
        """Mean watts between two times in ms, or None with too few readings."""
        w = [x for t, x in self.rows if start <= t <= stop]
        return statistics.mean(w) if len(w) >= 10 else None


def problem(res, unplugged, avg):
    """Why a run does not count, or None."""
    if res.get("state") != "done":
        return "test did not finish: " + str(res.get("state"))
    if not unplugged:
        return "charger was connected"
    if avg is None:
        return "too few battery readings"
    videos = [y.get("video") or {} for y in res.get("youtube", [])]
    if not videos or any(v.get("paused", True) or v.get("h") != 1080 for v in videos):
        return "video was not playing in 1080p the whole time"
    if any(v.get("hidden", True) for v in videos):
        return "browser window was not visible"
    times = [v.get("time", 0) for v in videos]
    if len(times) < 2 or any(b - a < 12 for a, b in zip(times, times[1:])):  # samples are 15 s apart
        return "video stalled"
    return None


def browse(mode, name, profiles, warm=False):
    """Run the browser's own self-test once. Returns (result, meter)."""
    out = OUT / f"{name}.json"
    out.unlink(missing_ok=True)
    env = dict(os.environ, TERN_TEST=str(out), TERN_TEST_MODE=mode, TERN_TEST_QUICK="1",
               TERN_TEST_SAMPLES=str(SAMPLES), TERN_PROFILE=str(profiles / mode))
    if warm:
        env["TERN_TEST_WARM"] = "1"
    if mode == "stock":
        env["ZEN_TERN_SQUEEZE"] = "0"
    cmd = [str(LAUNCH)]
    if shutil.which("gnome-session-inhibit"):  # keep the screen from dimming
        cmd = ["gnome-session-inhibit", "--inhibit", "idle", *cmd]
    meter = Meter()
    meter.start()
    with open(OUT / f"{name}.log", "w") as log:
        p = subprocess.Popen(cmd, env=env, stdout=log, stderr=log, start_new_session=True)
        try:
            p.wait(300 + SAMPLES * 20)
        except subprocess.TimeoutExpired:
            pass
        finally:
            if p.poll() is None:
                os.killpg(p.pid, 15)
                p.wait(30)
    meter.end.set()
    meter.join()
    try:
        return json.loads(out.read_text()), meter
    except (OSError, ValueError):
        return {"state": f"no result, see {name}.log"}, meter


def summary(runs):
    """Text for a list of (mode, watts)."""
    by = {m: [w for x, w in runs if x == m] for m in ("stock", "tern")}
    lines = [f"{label:<10} {statistics.mean(by[m]):6.2f} W   runs: " + ", ".join(f"{w:.2f}" for w in by[m])
             for m, label in (("stock", "Plain Zen"), ("tern", "Tern")) if by[m]]
    if len(by["stock"]) < 2 or len(by["tern"]) < 2:
        return "\n".join(lines + ["Too few good runs to compare."])
    a, b = statistics.mean(by["stock"]), statistics.mean(by["tern"])
    lines.append(f"Whole laptop, Tern against plain Zen: {(b - a) / a * 100:+.1f}%")
    if max(min(by["stock"]), min(by["tern"])) <= min(max(by["stock"]), max(by["tern"])):
        lines.append("The runs overlap, so this does NOT show a difference.")
    return "\n".join(lines)


def check():
    """Test the arithmetic without a browser or a battery."""
    global SYS
    def result(times, **change):
        """A finished self-test with one sample per video position."""
        return {"state": "done", "youtube": [{"video": {"paused": False, "hidden": False, "h": 1080, "time": t, **change}} for t in times]}
    good = result([20, 35, 50])
    assert problem(result([19.19, 19.23]), True, 9.0) == "video stalled"
    assert problem(result([20, 35, 36]), True, 9.0) == "video stalled"
    assert problem(result([20, 35], hidden=True), True, 9.0) == "browser window was not visible"
    assert problem(good, True, 9.0) is None
    assert problem(good, False, 9.0) and problem(good, True, None) and problem({"state": "running"}, True, 9.0)
    assert problem(result([20, 35], h=720), True, 9.0)
    assert "-20.0%" in summary([("stock", 10), ("stock", 10), ("tern", 8), ("tern", 8)])
    assert "overlap" in summary([("stock", 10), ("stock", 8), ("tern", 9), ("tern", 7)])
    assert "Too few" in summary([("stock", 10), ("tern", 8)])
    m = Meter()
    m.rows = [(t * 1000, 5.0 if t < 20 else 9.0) for t in range(40)]
    assert m.average(20000, 39000) == 9.0 and m.average(0, 3000) is None
    with tempfile.TemporaryDirectory() as t:
        SYS = pathlib.Path(t)
        for name, files in {"BAT0": {"type": "Battery", "status": "Discharging", "power_now": "6000000"},
                            "BAT1": {"type": "Battery", "status": "Discharging", "current_now": "200000", "voltage_now": "10000000"},
                            "mouse": {"type": "Battery", "scope": "Device", "status": "Charging", "power_now": "9000000"},
                            "AC": {"type": "Mains", "online": "0"}}.items():
            (SYS / name).mkdir()
            for f, v in files.items():
                (SYS / name / f).write_text(v + "\n")
        assert abs(watts() - 8.0) < 1e-9 and on_battery()
        (SYS / "BAT1/status").write_text("Charging\n")
        assert not on_battery()
    print("ok")


def main():
    """Check the computer, run every round, print and save the comparison."""
    if "--check" in sys.argv:
        return check()
    bad = []
    if not LAUNCH.exists():
        bad.append("Tern is not installed. Run linux/install.sh first.")
    if watts() is None:
        bad.append("This computer does not report battery drain.")
    elif not on_battery():
        bad.append("Unplug the charger.")
    if not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
        bad.append("Run this from the desktop, not over SSH.")
    if subprocess.run(["pgrep", "-u", str(os.getuid()), "-f", f"^{pathlib.Path.home()}/.local/opt/zen-tern/zen"],
                      stdout=subprocess.DEVNULL).returncode == 0:
        bad.append("Close Zen (Tern).")
    if bad:
        sys.exit("\n".join(bad))
    if "--dry-run" in sys.argv:
        return print(f"Ready. Drain now: {watts():.2f} W")
    subprocess.run([str(HERE / "install.sh")], check=True, stdout=subprocess.DEVNULL)  # current Tern files
    OUT.mkdir(exist_ok=True)
    print("Set a fixed brightness, close other programs, then do not touch the computer.")
    runs, notes = [], []
    with tempfile.TemporaryDirectory(prefix="tern-battery-", ignore_cleanup_errors=True) as t:
        for mode in ("stock", "tern"):
            print("Preparing", mode, flush=True)
            res, _ = browse(mode, f"{mode}-warmup", pathlib.Path(t), warm=True)
            if res.get("state") != "warm":
                sys.exit(f"Could not start the browser: {res.get('state')}")
        for i, mode in enumerate(ORDER, 1):
            name = f"{i}-{mode}"
            res, meter = browse(mode, name, pathlib.Path(t))
            avg = meter.average(res.get("youtubeFrom", 0), res.get("youtubeTo", 0))
            (OUT / f"{name}-watts.json").write_text(json.dumps(meter.rows))
            why = problem(res, meter.unplugged, avg)
            line = f"{name}: " + (f"not counted, {why}" if why else f"{avg:.2f} W")
            print(line, flush=True)
            notes.append(line)
            if not why:
                runs.append((mode, avg))
    text = summary(runs)
    (OUT / "summary.txt").write_text("\n".join(notes) + "\n\n" + text + "\n")
    print("\n" + text + f"\nSaved in {OUT}")


if __name__ == "__main__":
    main()
