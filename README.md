# Tern for Zen

**The [Zen browser](https://zen-browser.app), with less memory use on YouTube
and less wasted power.** Same engine, same look, same features.

Tern copies the official Zen and adds a small layer on top. It installs beside
your own Zen, with its own profile. Windows and Linux.

> Unofficial. Not made or supported by the Zen team. This repository contains
> no Zen files.

## Results

![RAM with one YouTube video: plain Zen 888 MB, Tern 671 MB](docs/ram.svg)

One 1080p60 YouTube video playing. Same Zen 1.28b, same add-ons (uBlock Origin,
Bitwarden), clean profiles, two runs each. RAM is what Task Manager shows for all
Zen processes together.

| Setup | Run 1 | Run 2 | Average |
|---|---|---|---|
| Plain Zen | 965 MB | 811 MB | 888 MB |
| Tern, normal YouTube | 894 MB | 818 MB | 856 MB |
| **Tern, lite YouTube (default)** | **645 MB** | **696 MB** | **671 MB** |

What this means:

- With one YouTube tab, Tern used **about 24% less RAM** than plain Zen.
- Almost all of that comes from lite YouTube. Without it, Tern and plain Zen are
  about the same here.
- By Gecko's own count, which includes memory that Windows moved out of RAM, the
  difference is smaller: 1,312 MB against 1,165 MB, or 11%.
- No setup dropped a frame.

Limits of this test: one laptop (NVIDIA T1200, 3440x1440), two runs, and other
windows covered Zen, which helps Tern because it only trims the main process in
the background. Run it on your own PC: `windows\compare-stock.cmd`.

### Downloads

Test server on the same machine, 600 MB file, checksum correct every time:

| Server | Plain Zen | Tern |
|---|---|---|
| Limits each connection to 10 MB/s | 60 s | 13 s |
| Allows only 3 connections | 60 s | 30 s |
| No limit | 1.2 s | 1.2 s |
| Refuses extra connections | 60 s | 60 s |
| Blocks you for 20 s at 5 connections | not tested | 72 s, complete |

A 1 GB file from a public server (OVH), on a cloud machine, two runs each: 59 and
63 s with one connection, 16 and 19 s with six. All four files had the same
checksum.

The same file on a Windows laptop with a line of about 900 Mbit/s:

| | 1 connection | Up to 6 |
|---|---|---|
| Round 1 | 24 s | 13 s |
| Round 2 | 63 s | 61 s |

In round 2 the server was slow for both, while the line was still at full speed.
When a server limits the total for your address, more connections do not help.

An earlier build allowed 16 connections. The server stopped answering that laptop
during such a test, so the limit is now six.

## What it does

**YouTube**
- Lite mode removes comments, side recommendations, Shorts shelves and previews
  on hover *before* the page builds them. Player, search, subscriptions, playlists
  and live chat stay.
- Turns AV1 off on NVIDIA chips that cannot decode it, so that YouTube sends VP9.
  On the test laptop the video decoder went from about 36% of a CPU core to 0.1%.

**Memory**
- Tabs you left 5 minutes ago go to sleep. The last 4 you used stay awake.
- Memory of idle processes goes back to the system. The tab in use and a playing
  video are not touched.

**Downloads**
- Large files come over several connections: four at first, then more only while
  they make it faster, six at most.
- The browser's normal download is connection 1, so no data is fetched twice. If
  a server does not play along, that download just goes on.
- A connection that is done takes half of the largest part left. Pause and resume
  work. When a server refuses, it waits longer each time instead of hammering.

**Power**
- Silent videos in hidden tabs are paused, and go on when you return.
- On battery, after 30 s without input and with no video, the screen is redrawn
  10 times a second instead of 60.

**Privacy**
- Tracker blocking is on. uBlock Origin and Bitwarden install on first start.

## Install

### Windows

Zen must already be installed. No admin rights needed.

1. Download this repository (Code > Download ZIP) and unzip it.
2. Close Zen (Tern) if it is open.
3. Double-click `windows\install.cmd`.
4. Open **Zen (Tern)** from the Start menu.

It installs to `%LOCALAPPDATA%\ZenTern`. The launcher is built on your PC from
`windows\zen-tern.cs`, with the compiler inside Windows. To update, run
`install.cmd` again. To remove it, run `uninstall.cmd`.

### Linux (64-bit)

    ./linux/install.sh               # downloads the official Zen, checks its SHA-256
    sudo ./linux/zram-setup.sh       # optional: compressed RAM
    ./linux/install.sh --uninstall

Sign in to your Mozilla account to bring your bookmarks, passwords and add-ons.

## Settings

Open `about:config`:

| Name | Default | Meaning |
|---|---|---|
| `tern.youtube.lite` | true | Lite YouTube. Reload the page after a change |
| `tern.power` | true | All power savings |
| `tern.unload.minutes` | 5 | Tabs left this long ago sleep. 0 = never |
| `tern.unload.keepRecent` | 4 | The last tabs you used never sleep |
| `tern.downloads.connections` | 6 | Most connections per download, up to 16. 1 = normal downloads |
| `tern.downloads.minSizeMB` | 8 | Smaller files always use one connection |
| `media.mediasource.eviction_threshold.video` | 33554432 | Video buffer in bytes |

The environment variable `ZEN_TERN_SQUEEZE=0` turns the memory squeezer off. On
Windows, `max` trims everything all the time: the lowest number, but sluggish.

## Measure it yourself (Windows)

Close Zen (Tern) first. The files are in `windows`:

| File | What it does | Time |
|---|---|---|
| `compare-stock.cmd` | Plain Zen against Tern, clean profiles. Writes `results\` | 20 min |
| `update-and-test.cmd` | Installs, then tests YouTube and downloads | 5 min |
| `test-downloads.cmd` | 1 GB file, 1 connection against 6. Uses 4 GB of traffic | 4 min |
| `compare-gpus.cmd` | Both graphics chips of a laptop | 6 min |
| `ram.cmd` | Memory of each process now | - |
| `test.cmd` | Memory with the squeezer off and on | 4 min |

`compare-gpus.cmd` sets the Windows graphics choice for this copy of Zen, then
removes it. If you stop it halfway, run it again to the end.

## Known limits

- YouTube changes its page often. If lite mode breaks, set `tern.youtube.lite` to
  false and open an issue.
- If a site breaks, click the shield in the address bar to stop blocking there.
- Settings shows "managed by your organization". That is
  `overlay/distribution/policies.json`, which installs the add-ons.
- On Windows, memory that is taken back can be written to the page file.
- DRM video (Netflix and similar) is not a goal.

## How it is built

| Path | Content |
|---|---|
| `overlay/tern.cfg` | Settings. Zen reads this at start |
| `overlay/tern/youtube.sys.mjs` | Lite YouTube |
| `overlay/tern/power.sys.mjs` | Video pausing, redraw rate, AV1 choice |
| `overlay/tern/downloads.sys.mjs` | Multi-connection downloads |
| `overlay/tern/boot.sys.mjs` | Tab sleep, memory cleaning, start-up |
| `overlay/tern/selftest.sys.mjs` | The tests |
| `windows/`, `linux/` | Installer and launcher for each system |

## Credits

The way the downloader grows, and never throws the first stream away, comes from
[hyperdownload](https://github.com/gelenmedya/hyperdownload) by gelenmedya (MIT).
The code here is written for Gecko and is our own. If you want torrents, a queue
or a download window on Windows, use hyperdownload itself.

## License

[MPL 2.0](LICENSE)
