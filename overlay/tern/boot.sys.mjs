/* Tern for Zen: downloader + memory rules. No interface changes. */
import { clearTimeout, setInterval, setTimeout } from "resource://gre/modules/Timer.sys.mjs";
import * as power from "chrome://tern/content/power.sys.mjs";
import * as youtube from "chrome://tern/content/youtube.sys.mjs";
const P = Services.prefs;

// Gecko forwards this to every page process: collect garbage, drop decoded
// images and spare caches, hand free pages back to the system.
let timer;
function trimLater(ms) {
  clearTimeout(timer);
  timer = setTimeout(() => {
    if (!P.getBoolPref("tern.trim", true)) return;
    // Never while someone is using the browser or a page is playing.
    const idle = Cc["@mozilla.org/widget/useridleservice;1"].getService(Ci.nsIUserIdleService).idleTime;
    const wins = [...Services.wm.getEnumerator("navigator:browser")];
    const playing = wins.some(w => w.gBrowser?.tabs.some(t => t.soundPlaying));
    const hidden = wins.every(w => w.windowState === w.STATE_MINIMIZED);
    if (playing || (idle < 60000 && !hidden)) return trimLater(60000);
    {
      Services.obs.notifyObservers(null, "memory-pressure", "heap-minimize");
    }
  }, ms);
}

// The tabs you used last always stay awake, so going back is instant.
// Older ones sleep after a few minutes. Pinned tabs, sound, calls and pages
// with unsent form text are never touched.
export function sleepIdleTabs(now = Date.now()) {
  const min = P.getIntPref("tern.unload.minutes", 5);
  if (!min) return 0;
  const keep = P.getIntPref("tern.unload.keepRecent", 4);
  const awake = [];
  for (const win of Services.wm.getEnumerator("navigator:browser")) {
    for (const tab of win.gBrowser?.tabs ?? []) {
      if (tab.linkedPanel && !tab.pinned) awake.push({ tab, win });
    }
  }
  awake.sort((x, y) => (y.tab.selected ? Infinity : y.tab.lastAccessed) - (x.tab.selected ? Infinity : x.tab.lastAccessed) || 0);
  let slept = 0;
  for (const { tab: t, win } of awake.slice(keep)) {
    if (t.selected || t.soundPlaying || t.pictureinpicture) continue;
    if (t.hasAttribute("sharing") || t.hasAttribute("busy")) continue;
    if (t.lastAccessed > now - min * 60000) continue;
    win.gBrowser.discardBrowser(t); // refuses pages that would lose form data
    slept++;
  }
  return slept;
}

function onWindow(win) {
  power.watchWindow(win);
  youtube.watchWindow(win);
  win.gBrowser?.addTabsProgressListener({
    onStateChange(browser, progress, req, flags) {
      const L = Ci.nsIWebProgressListener;
      if (progress.isTopLevel && flags & L.STATE_STOP && flags & L.STATE_IS_WINDOW) trimLater(12000);
    },
  });
  win.addEventListener("sizemodechange", () => {
    if (win.windowState === win.STATE_MINIMIZED) trimLater(3000);
  });
}

// Block trackers: fewer processes, less memory, faster pages. Set once, as a
// normal user setting, so that you can change it in Settings > Privacy.
function blockTrackersOnce() {
  if (P.getBoolPref("tern.trackers.done", false)) return;
  P.setBoolPref("tern.trackers.done", true);
  P.setBoolPref("privacy.trackingprotection.enabled", true);
  P.setBoolPref("privacy.trackingprotection.socialtracking.enabled", true);
  P.setStringPref("browser.contentblocking.category", "custom");
}

let started = false;
export function boot(stock = false) {
  Services.obs.addObserver(win => {
    try {
      if (!stock) onWindow(win);
      if (started) return;
      started = true;
      if (!stock) blockTrackersOnce();
      const test = Services.env.get("TERN_TEST");
      if (test) {
        Services.env.set("TERN_TEST", "");
        ChromeUtils.importESModule("chrome://tern/content/selftest.sys.mjs").run(win, test);
      }
      if (stock) return;
      power.start(win).catch(e => console.error("Tern power:", e));
      ChromeUtils.importESModule("chrome://tern/content/downloads.sys.mjs").install();
      setInterval(() => sleepIdleTabs(), 60000);
      trimLater(15000);
    } catch (e) {
      console.error("Tern:", e);
    }
  }, "browser-delayed-startup-finished");
}
