# Tern for Zen

An add-on layer for the [Zen browser](https://zen-browser.app). It copies the
official Zen and adds memory, power and download changes. Zen's engine and UI
stay as they are. It installs beside your own Zen, with its own profile.

This is an unofficial project. It is not made or supported by the Zen team.
No Zen files are in this repository.

## What it adds

- Tabs you left 5 minutes ago go to sleep. The last 4 you used stay awake.
- Memory of idle processes goes back to the system. The tab in use and a playing
  video are not touched.
- Tracker blocking, uBlock Origin and Bitwarden, installed on first start.
- Silent videos in hidden tabs are paused.
- On battery, after 30 s without input and with no video, the screen is redrawn
  10 times a second instead of 60.
- AV1 is turned off when the graphics chip cannot decode it. Sites then send VP9.
- Large downloads can use up to 12 connections, if a trial shows it is faster.

## Install

**Windows** (Zen must be installed; no admin rights needed)

    windows\install.cmd

It installs to `%LOCALAPPDATA%\ZenTern` and builds the small launcher from
`zen-tern.cs` with the compiler inside Windows. Remove it with `uninstall.cmd`.

**Linux** (64-bit; downloads the official Zen and checks its SHA-256)

    ./linux/install.sh
    sudo ./linux/zram-setup.sh     # optional: compressed RAM
    ./linux/install.sh --uninstall

Close Zen (Tern) before you install or update.

## Measurements

One Windows laptop: NVIDIA T1200 + Intel UHD, 3440x1440 screen, Bitwarden and
uBlock on, one YouTube video at 1080p60. RAM is Gecko's own total for all
processes. Each row is a single run.

| Case | RAM | Dropped frames |
|---|---|---|
| Window visible, AV1 | about 1,470 MB | 0 |
| Window covered, NVIDIA, VP9 | 1,153 MB | 0 of 7,788 |
| Window covered, Intel, AV1 | 1,279 MB | 39 of 7,737 |

- Stock Zen was not measured on this laptop, so these are not savings figures.
- With AV1 the decoder process used about 36% of one CPU core. With VP9: 0.1%.
- A 1 GB file on a line of about 130-200 Mbit/s: 12 connections took as long as 1
  in one run (52 s) and were slower in another. They can only help when the
  server limits each connection.

To measure your own PC, close Zen (Tern) and run:

| File in `windows` | What it does |
|---|---|
| `update-and-test.cmd` | Installs, then tests YouTube and downloads. Writes `selftest.json` |
| `compare-gpus.cmd` | Tests both graphics chips of a laptop |
| `ram.cmd` | Memory of each process now |
| `test.cmd` | Memory with the squeezer off and on |

`compare-gpus.cmd` sets the Windows graphics choice for this copy of Zen, then
removes it. If you stop it halfway, run it again to the end.

## Settings (about:config)

| Name | Default | Meaning |
|---|---|---|
| `tern.power` | true | All power savings |
| `tern.unload.minutes` | 5 | Tabs left this long ago sleep. 0 = never |
| `tern.unload.keepRecent` | 4 | The last tabs you used never sleep |
| `tern.downloads.connections` | 12 | Most connections per download. 1 = normal downloads |
| `tern.downloads.minSizeMB` | 8 | Smaller files use one connection |
| `media.mediasource.eviction_threshold.video` | 33554432 | Video buffer in bytes |

Environment variable `ZEN_TERN_SQUEEZE=0` turns the memory squeezer off. On
Windows, `max` trims everything all the time: the lowest number, but sluggish.

## Good to know

- If a site breaks, click the shield in the address bar to stop blocking there.
- Settings shows "managed by your organization". That is
  `overlay/distribution/policies.json`, which installs the add-ons.
- On Windows, memory that is taken back can be written to the page file.
- DRM video (Netflix and similar) is not a goal.

## Layout

- `overlay/`: the files added to Zen, the same for both systems
- `windows/`: installer, launcher and tests
- `linux/`: installer, launcher and zram setup

## License

[MPL 2.0](LICENSE)
