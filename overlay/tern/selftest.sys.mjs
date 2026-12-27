/* Self-test. Runs only when Zen is started with TERN_TEST=<result file>.
 * Records numbers only: never addresses or titles of your own tabs. */
import { setTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { Downloads } from "resource://gre/modules/Downloads.sys.mjs";
const P = Services.prefs;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const read = f => {
  try {
    return f();
  } catch {
    return null;
  }
};
const VIDEO = "https://www.youtube.com/watch?v=aqz-KE-bpKQ";
const FILE = "https://proof.ovh.net/files/1Gb.dat";
const ASK = `(() => {
  const v = content.document.querySelector("video");
  const p = content.wrappedJSObject.document.getElementById("movie_player");
  let nerd = null;
  try { const s = p.getStatsForNerds(); nerd = [s.codecs, s.resolution, s.bandwidth_kbps].map(String); } catch {}
  const why = { hidden: content.document.hidden, ready: v?.readyState };
  try { p.setPlaybackQualityRange("hd1080", "hd1080"); } catch {}
  if (v?.paused) v.play().catch(() => {});
  const q = v?.getVideoPlaybackQuality();
  // A clean profile may first get the cookie question: say no.
  if (!v) for (const x of content.document.querySelectorAll("form button, form input[type=submit]"))
    if (/consent/.test(content.location.host) && /reject|respinge/i.test(x.textContent + x.value + x.getAttribute("aria-label"))) { x.click(); break; }
  const n = s => content.document.querySelectorAll(s).length;
  why.nodes = n("*");
  why.comments = n("ytd-comment-thread-renderer");
  why.side = n("#related yt-lockup-view-model, #related ytd-compact-video-renderer");
  sendAsyncMessage("Tern:Video", v ? { ...why, paused: v.paused, time: v.currentTime, w: v.videoWidth, h: v.videoHeight,
    frames: q.totalVideoFrames, dropped: q.droppedVideoFrames, nerd } : { none: true, host: content.location.host, ...why });
})()`;

async function procs() {
  const p = await ChromeUtils.requestProcInfo();
  const kind = c => (/youtube\.com/.test(c.origin || "") ? "youtube" : c.type);
  const list = [{ type: "main", mb: p.memory / 1048576, cpu: p.cpuTime / 1e6 }];
  for (const c of p.children) list.push({ type: kind(c), mb: c.memory / 1048576, cpu: c.cpuTime / 1e6 });
  const by = {};
  for (const x of list) {
    const b = (by[x.type] ??= { n: 0, mb: 0, cpu: 0 });
    b.n++;
    b.mb += x.mb;
    b.cpu += x.cpu;
  }
  return { at: Date.now(), total: Math.round(list.reduce((s, x) => s + x.mb, 0)), by };
}

function delta(a, b) {
  const secs = (b.at - a.at) / 1000;
  const o = { totalMB: b.total };
  for (const [k, v] of Object.entries(b.by)) {
    o[k] = `${v.n}x ${Math.round(v.mb)} MB, cpu ${((v.cpu - (a.by[k]?.cpu ?? 0)) / 10 / secs).toFixed(1)}%`;
  }
  return o;
}

function video(browser) {
  return new Promise(done => {
    const mm = browser.messageManager;
    const got = m => {
      mm.removeMessageListener("Tern:Video", got);
      done(m?.data ?? null);
    };
    mm.addMessageListener("Tern:Video", got);
    mm.loadFrameScript("data:application/javascript," + encodeURIComponent(ASK), false);
    setTimeout(got, 3000);
  });
}

async function download(connections) {
  const def = P.getDefaultBranch("");
  const old = P.getIntPref("tern.downloads.connections", 6);
  const path = PathUtils.join(PathUtils.tempDir, `tern-test-${connections}.bin`);
  def.setIntPref("tern.downloads.connections", connections);
  const d = await Downloads.createDownload({ source: FILE, target: path });
  const t = Date.now();
  let error = null;
  let peak = 0;
  let last = 0;
  const run = d.start().catch(e => (error = String(e.message || e)));
  while (!d.stopped || !d.startTime) {
    await sleep(1000);
    peak = Math.max(peak, d.currentBytes - last);
    last = d.currentBytes;
    if (Date.now() - t > 150000 || error) break;
  }
  const s = (Date.now() - t) / 1000;
  const r = { connections, mb: Math.round(d.currentBytes / 1e6), secs: +s.toFixed(1), avgMBs: Math.round(d.currentBytes / 1e6 / s), peakMBs: Math.round(peak / 1e6), done: d.succeeded, error };
  if (!d.succeeded) await d.finalize(true).catch(() => {});
  await run;
  if (r.done) r.sha256 = (await IOUtils.computeHexDigest(path, "sha256")).slice(0, 16);
  await IOUtils.remove(path, { ignoreAbsent: true }).catch(() => {});
  def.setIntPref("tern.downloads.connections", old);
  return r;
}

export async function run(win, out) {
  const quick = !!Services.env.get("TERN_TEST_QUICK"); // no downloads, closes itself
  const warm = !!Services.env.get("TERN_TEST_WARM"); // only fetch add-ons and their lists
  const samples = Number(Services.env.get("TERN_TEST_SAMPLES")) || (quick ? 4 : 6); // 15 s each
  const res = { started: new Date().toISOString(), state: "running" };
  const save = () => IOUtils.writeJSON(out, res, { indent: true });
  try {
    await save();
    const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
    // A clean profile first downloads its add-ons.
    for (let i = 0; i < 60 && (await AddonManager.getAddonsByTypes(["extension"])).filter(x => x.isActive && !x.isBuiltin && !x.isSystem).length < 2; i++) {
      await sleep(1000);
    }
    await sleep(warm ? 45000 : quick ? 20000 : 15000);
    const g = Cc["@mozilla.org/gfx/info;1"].getService(Ci.nsIGfxInfo);
    res.info = {
      mode: Services.env.get("TERN_TEST_MODE") || "tern",
      lite: P.getBoolPref("tern.youtube.lite", false),
      zen: Services.appinfo.version, os: Services.appinfo.OS, gpu: read(() => g.adapterDescription), gpu2: read(() => g.adapterDescription2),
      ids: read(() => [g.adapterVendorID, g.adapterDeviceID]), gpu2Active: read(() => g.isGPU2Active),
      renderer: win.windowUtils.layerManagerType, fps: P.getIntPref("layout.frame_rate", -1),
      screen: [win.screen.width, win.screen.height, win.devicePixelRatio], cores: win.navigator.hardwareConcurrency,
      tabs: win.gBrowser.tabs.length, awake: win.gBrowser.tabs.filter(t => t.linkedPanel).length,
      trackers: P.getBoolPref("privacy.trackingprotection.enabled", false), av1: P.getBoolPref("media.av1.enabled", true),
      addons: (await AddonManager.getAddonsByTypes(["extension"])).filter(a => a.isActive && !a.isBuiltin && !a.isSystem).map(a => a.name),
      startMs: (() => { const s = Services.startup.getStartupInfo(); return s.firstPaint - s.process; })(),
    };
    if (warm) throw "warm-up only";
    if (Services.env.get("TERN_TEST_DOWNLOADS")) {
      res.downloads = [];
      for (const n of [1, 6, 1, 6]) {
        res.downloads.push(await download(n));
        await save();
        if (res.downloads.at(-1).error) break; // do not hammer a server that says no
        await sleep(30000);
      }
      res.state = "done";
      await save();
      return Services.startup.quit(Ci.nsIAppStartup.eForceQuit);
    }
    let a = await procs();
    await sleep(15000);
    res.beforeYouTube = delta(a, await procs());
    await save();

    const def = P.getDefaultBranch("");
    def.setIntPref("media.autoplay.default", 0);
    def.setBoolPref("media.block-autoplay-until-in-foreground", false);
    win.focus();
    const before = win.gBrowser.selectedTab;
    const t0 = win.performance.now();
    const tab = win.gBrowser.addTrustedTab(VIDEO);
    win.gBrowser.selectedTab = tab;
    tab.toggleMuteAudio();
    while (!tab.linkedBrowser.webProgress.isLoadingDocument && win.performance.now() - t0 < 5000) await sleep(20);
    while (tab.linkedBrowser.webProgress.isLoadingDocument && win.performance.now() - t0 < 30000) await sleep(20);
    res.youtubeLoadMs = Math.round(win.performance.now() - t0);
    await sleep(10000);
    await video(tab.linkedBrowser); // press play, 1080p
    await sleep(30000);
    res.youtubeFrom = Date.now();
    res.youtube = [];
    for (let i = 0; i < samples; i++) {
      a = await procs();
      await sleep(15000);
      res.youtube.push({ ...delta(a, await procs()), video: await video(tab.linkedBrowser) });
      await save();
    }
    res.youtubeTo = Date.now();
    try {
      res.codecs = g.CodecSupportInfo;
    } catch {}
    win.gBrowser.selectedTab = before;
    win.gBrowser.removeTab(tab);
    def.setIntPref("media.autoplay.default", 1);
    def.setBoolPref("media.block-autoplay-until-in-foreground", true);

    res.downloads = [];
    for (const n of quick ? [] : [1, 6]) {
      res.downloads.push(await download(n));
      await save();
    }
    a = await procs();
    await sleep(15000);
    res.after = delta(a, await procs());
    res.state = "done";
  } catch (e) {
    res.state = warm ? "warm" : "error: " + e + " " + e.stack;
  }
  await save();
  if (quick || warm) Services.startup.quit(Ci.nsIAppStartup.eForceQuit);
}
