/* Lite YouTube. Comments, side recommendations, Shorts shelves and previews on
 * hover are taken out of YouTube's data before the page builds them, so they
 * cost no memory. Player, search, subscriptions, playlists and live chat stay.
 * Turn it off with tern.youtube.lite = false, then reload the page. */

// Runs inside the YouTube page itself, before any of YouTube's own scripts.
function page() {
  const shortsShelf = x =>
    x &&
    typeof x === "object" &&
    !!(
      x.reelShelfRenderer ||
      x.richSectionRenderer?.content?.richShelfRenderer?.isShorts ||
      x.gridShelfViewModel?.contents?.[0]?.shortsLockupViewModel
    );
  const walk = o => {
    if (Array.isArray(o)) {
      for (let i = o.length - 1; i >= 0; i--) {
        if (shortsShelf(o[i])) o.splice(i, 1);
        else if (o[i] && typeof o[i] === "object") walk(o[i]);
      }
      return;
    }
    for (const k in o) {
      if (k === "inlinePlaybackEndpoint") delete o[k];
      else if (o[k] && typeof o[k] === "object") walk(o[k]);
    }
  };
  const lite = d => {
    try {
      if (!d || typeof d !== "object") return d;
      if (Array.isArray(d)) {
        if (d.length <= 8) for (const x of d) if (x?.watchNextResponse || x?.response) lite(x);
        return d;
      }
      // Videos opened from inside YouTube arrive in a wrapper.
      if (d.watchNextResponse) lite(d.watchNextResponse);
      if (d.response?.contents) lite(d.response);
      const w = d.contents?.twoColumnWatchNextResults;
      if (w) {
        if (w.secondaryResults) w.secondaryResults = { secondaryResults: { results: [] } };
        const list = w.results?.results?.contents;
        if (Array.isArray(list)) {
          w.results.results.contents = list.filter(
            x => x.itemSectionRenderer?.sectionIdentifier !== "comment-item-section"
          );
        }
        if (Array.isArray(d.engagementPanels)) {
          d.engagementPanels = d.engagementPanels.filter(
            p => !/comments/.test(p.engagementPanelSectionListRenderer?.panelIdentifier || "")
          );
        }
      } else if (d.contents?.twoColumnBrowseResultsRenderer || d.contents?.twoColumnSearchResultsRenderer) {
        walk(d.contents);
      } else if (d.onResponseReceivedActions || d.onResponseReceivedCommands) {
        walk(d.onResponseReceivedActions || d.onResponseReceivedCommands);
      }
    } catch {}
    return d;
  };

  let first;
  Object.defineProperty(window, "ytInitialData", {
    configurable: true,
    enumerable: true,
    get: () => first,
    set: v => (first = lite(v)),
  });
  const parse = JSON.parse;
  JSON.parse = function (...a) {
    return lite(parse.apply(this, a));
  };
  const json = Response.prototype.json;
  Response.prototype.json = function () {
    return json.call(this).then(lite);
  };

  const css = () => {
    const s = document.createElement("style");
    s.textContent =
      "ytd-video-preview, #video-preview, ytd-watch-flexy #related, ytd-watch-flexy #comments," +
      'ytd-guide-entry-renderer:has(a[title="Shorts"]), ytd-mini-guide-entry-renderer[aria-label="Shorts"]' +
      "{ display: none !important }";
    document.documentElement.append(s);
  };
  if (document.documentElement) css();
  else {
    new MutationObserver((_, o) => {
      if (!document.documentElement) return;
      o.disconnect();
      css();
    }).observe(document, { childList: true });
  }
}

// Runs in every tab, and does nothing outside www.youtube.com.
const FRAME = `(() => {
  const src = "data:text/javascript;charset=utf-8," + ${JSON.stringify(encodeURIComponent("(" + page + ")()"))};
  let ready = null;
  addEventListener("DOMWindowCreated", e => {
    try {
      const doc = e.target, win = doc.defaultView;
      if (win !== content || doc.location.protocol !== "https:" || doc.location.hostname !== "www.youtube.com") return;
      if (!Services.prefs.getBoolPref("tern.youtube.lite", true)) return;
      ready ??= ChromeUtils.compileScript(src);
      if (ready.script) ready.script.executeInGlobal(win);
      else doc.blockParsing(ready.then(s => { s.executeInGlobal(win); }), { blockScriptCreated: false });
    } catch (x) { Cu.reportError(x); }
  }, true);
})()`;

export function watchWindow(win) {
  win.messageManager.loadFrameScript("data:application/javascript;charset=utf-8," + encodeURIComponent(FRAME), true);
}
