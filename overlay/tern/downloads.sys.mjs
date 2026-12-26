/* Tern downloader. Gecko's normal download always starts first and keeps going.
 * If the file is big enough, a trial with parallel range requests writes to a
 * side file. Only if the trial is clearly faster does it take over; otherwise
 * it is dropped and the normal download never notices. */
import {
  DownloadCopySaver,
  DownloadLegacySaver,
  DownloadError,
} from "resource://gre/modules/DownloadCore.sys.mjs";
import { NetUtil } from "resource://gre/modules/NetUtil.sys.mjs";
import { FileUtils } from "resource://gre/modules/FileUtils.sys.mjs";

import { clearInterval, setInterval, setTimeout } from "resource://gre/modules/Timer.sys.mjs";

const MB = 1048576;
const MIN_SPLIT = 2 * MB; // never split a remainder smaller than twice this
const STALL_MS = 10000; // data stopped
const CONNECT_MS = 6000; // no answer at all
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sidePath = d => d.target.path + ".tern";
const pref = (n, d) => Services.prefs.getIntPref(n, d);

/** Same request a normal Gecko download makes, plus a Range header. */
async function openRange(download, from, to, validator, listener, pinned = true) {
  const src = download.source;
  const opts = {
    uri: src.url,
    contentPolicyType: Ci.nsIContentPolicy.TYPE_SAVEAS_DOWNLOAD,
  };
  if (src.loadingPrincipal) {
    opts.loadingPrincipal = src.loadingPrincipal;
    opts.triggeringPrincipal = Services.scriptSecurityManager.getSystemPrincipal();
    opts.securityFlags = Ci.nsILoadInfo.SEC_ALLOW_CROSS_ORIGIN_SEC_CONTEXT_IS_NULL;
  } else {
    opts.loadUsingSystemPrincipal = true;
  }
  const ch = NetUtil.newChannel(opts);
  if (!(ch instanceof Ci.nsIHttpChannel)) throw new Error("not http");
  if (ch instanceof Ci.nsIPrivateBrowsingChannel) ch.setPrivate(src.isPrivate);
  if (src.referrerInfo) ch.referrerInfo = src.referrerInfo;
  if (src.cookieJarSettings) ch.loadInfo.cookieJarSettings = src.cookieJarSettings;
  if (src.authHeader) ch.setRequestHeader("Authorization", src.authHeader, true);
  if (src.userContextId) {
    ch.loadInfo.originAttributes = {
      ...ch.loadInfo.originAttributes,
      userContextId: src.userContextId,
    };
  }
  ch.loadFlags |=
    Ci.nsIRequest.LOAD_BYPASS_CACHE | Ci.nsIRequest.INHIBIT_CACHING;
  ch.QueryInterface(Ci.nsIHttpChannelInternal);
  ch.channelIsForDownload = true;
  ch.forceAllowThirdPartyCookie = true;
  // HTTP/2 and HTTP/3 would put every range on one shared connection.
  ch.allowSpdy = false;
  ch.allowHttp3 = false;
  ch.setRequestHeader("Accept-Encoding", "identity", false);
  ch.setRequestHeader("Range", `bytes=${from}-${to}`, false);
  if (validator) ch.setRequestHeader("If-Range", validator, false);
  if (src.adjustChannel) await src.adjustChannel(ch);
  ch.asyncOpen(listener);
  return ch;
}

const header = (ch, n) => {
  try {
    return ch.getResponseHeader(n);
  } catch {
    return "";
  }
};

function readRange(ch) {
  if (ch.responseStatus !== 206) return null;
  const enc = header(ch, "Content-Encoding");
  if (enc && enc !== "identity") return null;
  const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(header(ch, "Content-Range"));
  return m && { from: +m[1], to: +m[2], total: +m[3] };
}

/** Ask for one byte: does the server do ranges, and how big is the file? */
function probe(download, at = 0) {
  return new Promise(resolve => {
    let info = null;
    openRange(download, at, at, "", {
      onStartRequest(req) {
        try {
          const ch = req.QueryInterface(Ci.nsIHttpChannel);
          const r = readRange(ch);
          if (!r || r.from !== at) return;
          const etag = header(ch, "ETag");
          info = {
            total: r.total,
            type: ch.contentType,
            // Weak validators are not allowed in If-Range.
            validator: etag && !etag.startsWith("W/") ? etag : header(ch, "Last-Modified"),
          };
        } catch {}
      },
      onDataAvailable(req, s, o, n) {
        if (!info) return req.cancel(Cr.NS_BINDING_ABORTED);
        NetUtil.readInputStreamToString(s, n);
      },
      onStopRequest() {
        resolve(info);
      },
    }).catch(() => resolve(null));
  });
}

async function eligible(download) {
  if (!/^https?:/i.test(download.source.url)) return null;
  if (pref("tern.downloads.connections", 12) < 2) return null;
  const info = await probe(download);
  if (!info || !info.validator) return null; // cannot prove all parts match
  if (info.total < pref("tern.downloads.minSizeMB", 8) * MB) return null;
  // A second request must agree. Catches one-time links before we commit.
  const again = await probe(download, info.total - 1);
  if (!again || again.total !== info.total || again.validator !== info.validator) return null;
  return info;
}

class FallBack extends Error {}

class Job {
  constructor(saver, info, setProgress) {
    Object.assign(this, { saver, info, setProgress });
    this.download = saver.download;
    this.path = sidePath(this.download);
    this.workers = new Set();
    this.limit = pref("tern.downloads.connections", 12);
    this.max = Math.min(4, this.limit); // grows while it helps
    this.rate = 0;
    this.dead = false;
    this.fails = 0;
    this.last = 0;
    this.done = Promise.withResolvers();
    this.done.promise.catch(() => {});
    const old = saver._ternState;
    if (old && old.total === info.total && old.validator === info.validator && old.path === this.path) {
      this.todo = old.todo; // resume after pause
    } else {
      const n = Math.min(this.max, Math.max(1, Math.floor(info.total / MIN_SPLIT)));
      const size = Math.ceil(info.total / n);
      this.todo = [];
      for (let a = 0; a < info.total; a += size) {
        this.todo.push({ pos: a, end: Math.min(a + size, info.total) });
      }
    }
    this.got = info.total - this.todo.reduce((s, r) => s + r.end - r.pos, 0);
  }

  progress(force) {
    const now = Date.now();
    if (!force && now - this.last < 100) return;
    this.last = now;
    this.setProgress(this.got, this.info.total, !!this.download.tryToKeepPartialData && this.got > 0);
  }

  run() {
    this.progress(true);
    this.pump();
    let mark = this.got;
    let at = Date.now();
    // A connection that goes silent is dropped and its range is asked again.
    this.watch = setInterval(() => {
      const now = Date.now();
      for (const w of this.workers) {
        if (now - w.seen > (w.live ? STALL_MS : CONNECT_MS)) w.ch?.cancel(Cr.NS_BINDING_ABORTED);
      }
      // Add connections only while each step makes the download faster.
      const rate = (this.got - mark) / ((now - at) / 1000);
      mark = this.got;
      at = now;
      if (rate > this.rate * 1.08 && this.workers.size >= this.max && this.max < this.limit) {
        this.max = Math.min(this.max * 2, this.limit);
        this.pump();
      }
      this.rate = rate;
    }, 1000);
    return this.done.promise.finally(() => clearInterval(this.watch));
  }

  pump() {
    if (this.dead) return;
    while (this.workers.size < this.max) {
      let r = this.todo.shift();
      if (!r) {
        // Idle slot: take half of the largest range still in flight.
        let big = null;
        for (const w of this.workers) {
          if (!big || w.end - w.pos > big.end - big.pos) big = w;
        }
        if (!big || big.end - big.pos < 2 * MIN_SPLIT) break;
        const mid = big.pos + Math.ceil((big.end - big.pos) / 2);
        r = { pos: mid, end: big.end };
        big.end = mid;
      }
      this.fetch(r);
    }
    if (!this.workers.size && !this.todo.length) {
      if (this.got === this.info.total) this.finish();
      else this.stop(new FallBack("size mismatch"));
    }
  }

  fetch(r) {
    this.workers.add(r);
    r.seen = Date.now();
    let out = null;
    let ok = false;
    const close = () => {
      try {
        out?.close();
      } catch (e) {
        if (!this.dead) this.stop(this.diskError(e));
      }
      out = null;
    };
    openRange(this.download, r.pos, r.end - 1, this.info.validator, {
      onStartRequest: req => {
        r.ch = req;
        if (this.dead) return req.cancel(Cr.NS_BINDING_ABORTED);
        let got = null;
        try {
          got = readRange(req.QueryInterface(Ci.nsIHttpChannel));
        } catch {}
        if (req.QueryInterface(Ci.nsIHttpChannel).responseStatus === 200) {
          // If-Range said the file changed on the server.
          return this.stop(new FallBack("file changed"));
        }
        if (!got || got.from !== r.pos || got.total !== this.info.total) {
          return req.cancel(Cr.NS_BINDING_ABORTED);
        }
        try {
          const f = Cc["@mozilla.org/network/file-output-stream;1"].createInstance(Ci.nsIFileOutputStream);
          f.init(new FileUtils.File(this.path), 0x02 | 0x08, 0o600, 0); // write | create, no truncate
          f.QueryInterface(Ci.nsISeekableStream).seek(0, r.pos);
          out = Cc["@mozilla.org/network/buffered-output-stream;1"].createInstance(Ci.nsIBufferedOutputStream);
          out.init(f, 262144);
          ok = true;
          r.live = true;
          r.seen = Date.now();
        } catch (e) {
          this.stop(this.diskError(e));
        }
      },
      onDataAvailable: (req, stream, off, count) => {
        if (this.dead || !ok) return req.cancel(Cr.NS_BINDING_ABORTED);
        let n = Math.min(count, r.end - r.pos);
        while (n > 0) {
          let w;
          try {
            w = out.writeFrom(stream, n);
          } catch (e) {
            return this.stop(this.diskError(e));
          }
          if (!w) return this.stop(this.diskError(new Error("short write")));
          n -= w;
          r.pos += w;
          this.got += w;
        }
        if (r.pos >= r.end) req.cancel(Cr.NS_BINDING_ABORTED); // range was split
        r.seen = Date.now();
        this.progress();
      },
      onStopRequest: () => {
        close();
        this.end(r, ok);
      },
    }).then(
      ch => (r.ch ??= ch),
      () => this.end(r, false)
    );
  }

  end(r, ok) {
    if (!this.workers.delete(r)) return;
    if (r.pos < r.end) this.todo.push({ pos: r.pos, end: r.end });
    if (this.dead) {
      if (!this.workers.size) this.idle?.();
      return;
    }
    if (r.pos < r.end) {
      if (!ok) {
        // Server refused this connection: use fewer.
        this.limit = this.max = Math.max(1, Math.min(this.max, this.workers.size));
      }
      if (++this.fails > 40) return this.stop(new DownloadError({ result: Cr.NS_ERROR_NET_INTERRUPT, inferCause: true }));
      const wait = ok ? 200 : 1000;
      setTimeout(() => this.pump(), wait);
      return;
    }
    this.pump();
  }

  diskError(e) {
    const err = new DownloadError({ result: e.result || Cr.NS_ERROR_FAILURE, message: e.message });
    err.becauseTargetFailed = true;
    return err;
  }

  finish() {
    if (this.dead) return;
    this.dead = true;
    this.progress(true);
    this.done.resolve();
  }

  /** Stop all connections, wait until files are closed, then reject. */
  async stop(error) {
    if (this.dead) return;
    this.dead = true;
    if (this.workers.size) {
      const idle = new Promise(res => (this.idle = res));
      for (const w of [...this.workers]) w.ch?.cancel(Cr.NS_BINDING_ABORTED);
      await idle;
    }
    this.saver._ternState = {
      ...this.info,
      path: this.path,
      todo: this.todo.map(({ pos, end }) => ({ pos, end })),
    };
    this.done.reject(error);
  }
}

/** SHA-256 for Safe Browsing's malware check on programs and installers. */
async function hashIfRisky(path, name) {
  let risky = false;
  try {
    const svc = Cc["@mozilla.org/reputationservice/application-reputation-service;1"].getService(
      Ci.nsIApplicationReputationService
    );
    risky = svc.isBinary(name) || svc.isExecutable(name);
  } catch {
    risky = true;
  }
  if (!risky) return null;
  const hex = await IOUtils.computeHexDigest(path, "sha256");
  return hex.replace(/../g, h => String.fromCharCode(parseInt(h, 16)));
}

/** Put the finished side file in place and let Gecko do its usual checks. */
async function finishJob(saver, job, setProps) {
  const d = saver.download;
  if ((await IOUtils.stat(job.path)).size !== job.info.total) throw new FallBack("size on disk");
  saver._ternState = null;
  setProps({ contentType: job.info.type });
  await IOUtils.move(job.path, d.target.partFilePath || d.target.path);
  saver._sha256Hash = await hashIfRisky(d.target.partFilePath || d.target.path, PathUtils.filename(d.target.path));
  saver._signatureInfo = [];
  await saver._checkReputationAndMove(setProps);
}

const dropSide = d => IOUtils.remove(sidePath(d), { ignoreAbsent: true }).catch(() => {});

/** Run Gecko's download and, beside it, the trial. */
async function race(saver, copySaver, original, stopOriginal, setProgress, setProps) {
  const d = saver.download;
  const st = (saver._ternRace = { canceled: false, job: null, won: false });
  let bytes = 0, total = 0, over = false;
  const running = original((b, t, p) => {
    bytes = b;
    total = t;
    if (!st.won) setProgress(b, t, p);
  }).finally(() => (over = true));
  running.catch(() => {});

  const trial = (async () => {
    const gone = () => over || st.canceled;
    const min = pref("tern.downloads.minSizeMB", 8) * MB;
    if (pref("tern.downloads.connections", 12) < 2 || !/^https?:/i.test(d.source.url)) return false;
    for (let i = 0; !bytes && i < 60; i++) {
      await sleep(250);
      if (gone()) return false;
    }
    await sleep(500);
    let b0 = bytes, t0 = Date.now();
    await sleep(1000);
    let base = (bytes - b0) / ((Date.now() - t0) / 1000);
    if (gone() || !bytes || (total > 0 && total < min)) return false;
    if (total > 0 && (total - bytes) / Math.max(base, 1) < 5) return false; // nearly done anyway
    b0 = bytes;
    t0 = Date.now();
    const info = await Promise.race([eligible(d), sleep(8000).then(() => null)]);
    if (gone() || !info || (total > 0 && total !== info.total)) return false;
    if (Date.now() - t0 > 500) base = Math.max(base, (bytes - b0) / ((Date.now() - t0) / 1000));

    await dropSide(d);
    const job = (st.job = new Job(copySaver, info, () => {}));
    job.run().catch(() => {});
    let prev = 0;
    for (let i = 1; i <= 12 && !job.dead; i++) {
      const t = Date.now();
      await sleep(1000);
      if (gone()) break;
      const rate = (job.got - prev) / ((Date.now() - t) / 1000);
      prev = job.got;
      if (i >= 2 && rate > base * 1.3 && (info.total - job.got) / rate < (info.total - bytes) / Math.max(base, 1)) {
        return true;
      }
    }
    return job.dead && job.got === info.total && !gone();
  })().catch(e => (console.error("Tern trial:", e), false));

  const won = await Promise.race([trial, running.then(() => false, () => false)]);
  if (!won || over || st.canceled) {
    st.canceled ||= over; // stop a trial that is still going
    await st.job?.stop(new FallBack("not faster"));
    copySaver._ternState = null;
    if (st.job) await dropSide(d);
    // The trial may have lost while Gecko is still busy: just wait for it.
    try {
      return await running;
    } finally {
      saver._ternRace = null;
    }
  }

  st.won = true;
  const { job } = st;
  stopOriginal();
  await running.catch(() => {});
  try {
    const floor = bytes;
    job.setProgress = (b, t, p) => setProgress(Math.max(b, Math.min(floor, t)), t, p);
    if (!st.canceled) await job.done.promise;
    if (st.canceled) throw new DownloadError({ message: "Saver canceled." });
    await finishJob(copySaver, job, setProps);
  } catch (e) {
    if (st.canceled && !d.tryToKeepPartialData) {
      copySaver._ternState = null;
      await dropSide(d);
    }
    throw e;
  } finally {
    saver._ternRace = null;
  }
}

export function install() {
  const copy = DownloadCopySaver.prototype;
  const legacy = DownloadLegacySaver.prototype;
  const copyExecute = copy.execute;
  const copyCancel = copy.cancel;
  const copyRemove = copy.removeData;
  const legacyExecute = legacy.execute;
  const legacyCancel = legacy.cancel;

  copy.execute = async function (setProgress, setProps) {
    this._canceled = false;
    const state = this._ternState;
    if (state) {
      // Resume after a pause: the server and the size are already known.
      const job = new Job(this, state, setProgress);
      this._ternRace = { canceled: false, job, won: true };
      try {
        await job.run();
        return await finishJob(this, job, setProps);
      } catch (e) {
        if (!(e instanceof FallBack)) throw e;
        this._ternState = null;
        await dropSide(this.download);
      } finally {
        this._ternRace = null;
      }
      return copyExecute.call(this, setProgress, setProps);
    }
    // Gecko started this one itself: let Gecko resume it.
    if (this.entityID) return copyExecute.call(this, setProgress, setProps);
    try {
      return await race(
        this, this,
        progress => copyExecute.call(this, progress, setProps),
        () => copyCancel.call(this),
        setProgress, setProps
      );
    } catch (e) {
      if (!(e instanceof FallBack)) throw e;
      this._ternState = null;
      this._canceled = false;
      this.entityID = null;
      await dropSide(this.download);
      return copyExecute.call(this, setProgress, setProps);
    }
  };

  function cancelRace(saver) {
    const st = saver._ternRace;
    if (!st) return false;
    st.canceled = true;
    if (!st.won) return false; // Gecko's own download is still the real one
    st.job.stop(new DownloadError({ message: "Saver canceled." }));
    return true;
  }
  copy.cancel = function () {
    this._canceled = true;
    if (!cancelRace(this)) copyCancel.call(this);
  };
  copy.removeData = async function (...a) {
    this._ternState = null;
    if (this.copySaver) this.copySaver._ternState = null;
    await dropSide(this.download);
    return copyRemove.apply(this, a);
  };

  // Clicked links arrive as "legacy" downloads.
  legacy.execute = async function (setProgress, setProps) {
    if (this.firstExecutionFinished || this.copySaver) return legacyExecute.call(this, setProgress, setProps);
    const s = new DownloadCopySaver();
    s.download = this.download;
    s.alreadyAddedToHistory = true;
    try {
      return await race(
        this, s,
        progress => legacyExecute.call(this, progress, setProps),
        () => {
          this.copySaver = s; // from now on pause and resume go to the new one
          this.deferCanceled.resolve();
        },
        setProgress, setProps
      );
    } catch (e) {
      if (!(e instanceof FallBack)) throw e;
      s._ternState = null;
      s.entityID = null;
      await dropSide(this.download);
      this.copySaver = s;
      return copyExecute.call(s, setProgress, setProps);
    }
  };
  legacy.cancel = function (...a) {
    if (!cancelRace(this)) legacyCancel.apply(this, a);
  };
}
