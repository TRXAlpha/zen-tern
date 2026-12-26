/* Tern power saver.
 * 1. Silent videos in tabs you cannot see are paused, and go on when you return.
 * 2. On battery, when nobody touched the computer for 30 s and no video plays,
 *    the screen is redrawn 10 times a second instead of 60. Any input ends it.
 * 3. If the graphics chip cannot decode AV1 but can decode VP9, sites get VP9. */
import { setInterval, setTimeout } from "resource://gre/modules/Timer.sys.mjs";
const P = Services.prefs;
const on = () => P.getBoolPref("tern.power", true);

// Runs in each page. Only muted or soundless videos; never calls or streams
// from a camera, never picture-in-picture.
const PAGE = `(() => {
  const paused = new Set();
  const all = () => { try { return [...content.document.querySelectorAll("video")]; } catch { return []; } };
  addMessageListener("Tern:Hide", () => {
    for (const v of all()) {
      if (v.paused || v.ended || v.srcObject || v.isCloningElementVisually) continue;
      if (content.document.pictureInPictureElement === v) continue;
      if (!(v.muted || v.volume === 0 || v.mozHasAudio === false)) continue;
      paused.add(v);
      v.pause();
    }
  });
  addMessageListener("Tern:Show", () => {
    for (const v of paused) if (v.isConnected && v.paused) v.play().catch(() => {});
    paused.clear();
  });
  addMessageListener("Tern:Ask", () => {
    sendAsyncMessage("Tern:Tell", all().some(v => !v.paused && !v.ended && v.readyState > 2));
  });
})()`;

const hiddenOk = t => t.linkedPanel && !t.selected && !t.soundPlaying && !t.pictureinpicture && !t.hasAttribute("sharing");
const send = (t, name) => {
  try {
    t.linkedBrowser.messageManager?.sendAsyncMessage(name);
  } catch {}
};

export function pauseHidden() {
  if (!on()) return;
  for (const win of Services.wm.getEnumerator("navigator:browser")) {
    for (const t of win.gBrowser?.tabs ?? []) if (hiddenOk(t)) send(t, "Tern:Hide");
  }
}

export function watchWindow(win) {
  win.messageManager.loadFrameScript("data:application/javascript;charset=utf-8," + encodeURIComponent(PAGE), true);
  win.gBrowser.tabContainer.addEventListener("TabSelect", e => {
    send(e.target, "Tern:Show");
    const old = e.detail?.previousTab;
    if (old && on()) win.setTimeout(() => old.isConnected && hiddenOk(old) && send(old, "Tern:Hide"), 8000);
  });
}

/* ---------- Fewer redraws while you are away, on battery ---------- */
let slow = false;
export function setSlow(want) {
  if (want === slow) return;
  slow = want;
  Services.prefs.getDefaultBranch("").setIntPref("layout.frame_rate", want ? 10 : -1);
}

/** Does any visible page play a video? No answer in 1 s counts as yes. */
export async function videoVisible() {
  for (const win of Services.wm.getEnumerator("navigator:browser")) {
    const b = win.gBrowser?.selectedBrowser;
    if (win.gBrowser?.tabs.some(t => t.soundPlaying || t.pictureinpicture)) return true;
    if (!b?.messageManager || !/^https?:/.test(b.currentURI.spec)) continue;
    const playing = await new Promise(done => {
      const mm = b.messageManager;
      const got = m => {
        mm.removeMessageListener("Tern:Tell", got);
        done(m ? m.data : true);
      };
      mm.addMessageListener("Tern:Tell", got);
      mm.sendAsyncMessage("Tern:Ask");
      setTimeout(got, 1000);
    });
    if (playing) return true;
  }
  return false;
}

let battery = null;
let away = false;
async function maybeSlow() {
  const ok = on() && away && battery && !battery.charging && !(await videoVisible());
  setSlow(!!ok && away);
}

/* ---------- Video format your graphics chip can decode ---------- */
export function wantsNoAv1(info, vendor = "", device = "") {
  const has = c => new RegExp(`^${c}\\b.*HWDEC`, "m").test(info);
  // On laptops with two chips Gecko can report AV1 that the active chip lacks.
  // NVIDIA decodes AV1 from the RTX 30 series on (device ids 0x2200 and up).
  if (/^0x10de$/i.test(vendor) && parseInt(device, 16) < 0x2200) return true;
  return has("VP9") && !has("AV1");
}

function checkAv1() {
  try {
    const g = Cc["@mozilla.org/gfx/info;1"].getService(Ci.nsIGfxInfo);
    let ids = [g.adapterVendorID, g.adapterDeviceID];
    try {
      if (g.isGPU2Active) ids = [g.adapterVendorID2, g.adapterDeviceID2];
    } catch {}
    let info = "";
    try {
      info = g.CodecSupportInfo;
    } catch {}
    if (on() && wantsNoAv1(info, ...ids)) P.getDefaultBranch("").setBoolPref("media.av1.enabled", false);
  } catch {}
}

export async function start(win) {
  setInterval(pauseHidden, 60000);
  const idle = Cc["@mozilla.org/widget/useridleservice;1"].getService(Ci.nsIUserIdleService);
  idle.addIdleObserver(
    {
      observe(s, topic) {
        away = topic === "idle";
        if (away) maybeSlow();
        else setSlow(false);
      },
    },
    30
  );
  checkAv1();
  setTimeout(checkAv1, 20000); // the codec list is complete only later
  try {
    battery = await win.navigator.getBattery();
    battery.addEventListener("chargingchange", () => (away ? maybeSlow() : setSlow(false)));
  } catch {}
}
