/* Tern downloader: many connections for one file, without wasted data.
 * The browser's normal download starts at once and is connection 1. Helpers
 * fetch later parts of the file at the same time. When the normal stream
 * reaches the place where the helpers began, its bytes are copied into their
 * file and it is replaced by a helper. If the server does not play along, the
 * helpers are dropped and the normal download goes on as if nothing happened.
 *
 * It starts with four connections and adds more only while they make the
 * download faster. This way of growing, and never throwing the first stream
 * away, come from hyperdownload by gelenmedya (MIT),
 * https://github.com/gelenmedya/hyperdownload. The code here is our own. */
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
const START = 4; // connections at first
const MOST = 16; // never more, whatever the setting
const USUAL = 6; // what browsers use per server; more can get you blocked
const PATIENCE = 12; // tries in a row that brought nothing
const GROW_MS = 2000; // how long to watch an added connection
const GROW_GAIN = 1.1; // it must bring 10%
const CHECK = 65536; // bytes compared where the two streams meet
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sidePath = d => d.target.path + ".tern";
const pref = (n, d) => Services.prefs.getIntPref(n, d);
const most = () => Math.min(MOST, pref("tern.downloads.connections", USUAL));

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
  if (most() < 2) return null;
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
  /** `head`: the first bytes, which the normal stream still brings. */
  constructor(saver, info, setProgress, head = 0, base = 0) {
    Object.assign(this, { saver, info, setProgress, head, base });
    this.download = saver.download;
    this.path = sidePath(this.download);
    this.workers = new Set();
    this.limit = most() - (head ? 1 : 0);
    this.max = Math.max(1, Math.min(START - (head ? 1 : 0), this.limit));
    this.dead = false;
    this.fails = 0;
    this.last = 0;
    this.done = Promise.withResolvers();
    this.done.promise.catch(() => {});
    const old = saver._ternState;
    if (!head && old && old.total === info.total && old.validator === info.validator && old.path === this.path) {
      this.todo = old.todo; // resume after pause
    } else {
      const rest = info.total - head;
      const n = Math.min(this.max, Math.max(1, Math.floor(rest / MIN_SPLIT)));
      const size = Math.ceil(rest / n);
      this.todo = [];
      for (let at = head; at < info.total; at += size) {
        this.todo.push({ pos: at, end: Math.min(at + size, info.total) });
      }
    }
    this.got = info.total - head - this.todo.reduce((sum, r) => sum + r.end - r.pos, 0);
  }

  /** The normal stream's bytes are in our file now. */
  headDone() {
    this.got += this.head;
    this.head = 0;
    this.limit++;
    this.max++;
    this.pump();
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
    let mark = this.got, at = Date.now(), before = 0, was = 0, misses = 0, slow = 0;
    this.watch = setInterval(() => {
      const now = Date.now();
      // A connection that goes silent is dropped and its range is asked again.
      for (const w of this.workers) {
        if (now - w.seen > (w.live ? STALL_MS : CONNECT_MS)) w.ch?.cancel(Cr.NS_BINDING_ABORTED);
      }
      if (this.head) {
        mark = this.got;
        at = now;
        return;
      }
      if (now - at < GROW_MS) return;
      const rate = (this.got - mark) / ((now - at) / 1000);
      mark = this.got;
      at = now;
      // Some servers and routers slow down when there are many connections.
      slow = this.base && rate < this.base * 0.6 ? slow + 1 : 0;
      if (slow >= 2 && this.max > 1) {
        this.limit = this.max = 1;
        misses = 2;
        [...this.workers].slice(1).forEach(w => w.ch?.cancel(Cr.NS_BINDING_ABORTED));
        return;
      }
      if (misses >= 2) return;
      // Every connection brings its full share: the server limits each one,
      // so add half as many again. A smaller gain: one more. None: stop.
      let add = Math.ceil(this.max / 2);
      if (before) {
        misses = rate < before * GROW_GAIN ? misses + 1 : 0;
        if (rate - before < before * (this.max / was - 1) * 0.7) add = 1;
      }
      const left = this.info.total - this.got;
      if (misses >= 2 || this.max >= this.limit || left < 2 * MIN_SPLIT * (this.max + 1)) return;
      before = rate;
      was = this.max;
      this.max = Math.min(this.limit, this.max + add);
      this.pump();
    }, 500);
    return this.done.promise.finally(() => clearInterval(this.watch));
  }

  pump() {
    if (this.dead || Date.now() < (this.quiet || 0) - 50) return;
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
    if (!this.workers.size && !this.todo.length && !this.head) {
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
        this.fails = 0;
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
      // Several in a row without a byte: the server may be blocking us. Wait
      // longer each time, with one connection. A give-up can be resumed.
      if (++this.fails > PATIENCE) return this.stop(new DownloadError({ result: Cr.NS_ERROR_NET_INTERRUPT, inferCause: true }));
      const wait = this.fails < 4 ? (ok ? 200 : 1000) : Math.min(15000, 1000 * 2 ** (this.fails - 3));
      if (this.fails >= 4) {
        this.max = this.limit = 1;
        this.quiet = Date.now() + wait;
      }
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

/** Copy the first `end` bytes of the normal download into our file. */
async function copyHead(from, to, end) {
  const f = Cc["@mozilla.org/network/file-output-stream;1"].createInstance(Ci.nsIFileOutputStream);
  f.init(new FileUtils.File(to), 0x02 | 0x08, 0o600, 0); // write | create, no truncate
  const out = Cc["@mozilla.org/binaryoutputstream;1"].createInstance(Ci.nsIBinaryOutputStream);
  out.setOutputStream(f);
  try {
    let tail = null;
    for (let at = 0; at < end; ) {
      const part = await IOUtils.read(from, { offset: at, maxBytes: Math.min(MB, end - at) });
      if (!part.length) return null;
      out.writeByteArray(part);
      at += part.length;
      tail = part;
    }
    return tail;
  } finally {
    out.close();
  }
}

/** Bytes `from` to `end` from the server, to compare with the copy. */
function fetchBytes(download, info, from, end) {
  return new Promise(resolve => {
    const parts = [];
    let ok = false;
    openRange(download, from, end - 1, info.validator, {
      onStartRequest(req) {
        try {
          const got = readRange(req.QueryInterface(Ci.nsIHttpChannel));
          ok = !!got && got.from === from && got.total === info.total;
        } catch {}
      },
      onDataAvailable(req, stream, off, n) {
        if (!ok) return req.cancel(Cr.NS_BINDING_ABORTED);
        const bin = Cc["@mozilla.org/binaryinputstream;1"].createInstance(Ci.nsIBinaryInputStream);
        bin.setInputStream(stream);
        parts.push(...bin.readByteArray(n));
      },
      onStopRequest: () => resolve(ok && parts.length === end - from ? parts : null),
    }).catch(() => resolve(null));
  });
}

/** Run Gecko's download as connection 1, and the helpers beside it. */
async function race(saver, copySaver, original, stopOriginal, setProgress, setProps) {
  const d = saver.download;
  const st = (saver._ternRace = { canceled: false, job: null, won: false });
  let bytes = 0, total = 0, over = false;
  const report = p => {
    const j = st.job;
    if (j && !j.dead && j.head) setProgress(Math.min(bytes, j.head) + j.got, j.info.total, p);
    else setProgress(bytes, total, p);
  };
  const running = original((b, t, p) => {
    bytes = b;
    total = t;
    if (!st.won) report(p);
  }).finally(() => (over = true));
  running.catch(() => {});

  const helpers = (async () => {
    const gone = () => over || st.canceled;
    const min = pref("tern.downloads.minSizeMB", 8) * MB;
    if (most() < 2 || !/^https?:/i.test(d.source.url)) return false;
    for (let i = 0; !bytes && i < 150; i++) {
      await sleep(100);
      if (gone()) return false;
    }
    if (total > 0 && total < min) return false;
    const b0 = bytes, t0 = Date.now();
    const info = await Promise.race([eligible(d), sleep(8000).then(() => null)]);
    const answer = (Date.now() - t0) / 2000; // seconds for one request
    // The size must agree. It would not if the normal stream were compressed.
    if (gone() || !info || total !== info.total) return false;
    if (Date.now() - t0 < 700) await sleep(700 - (Date.now() - t0));
    const base = (bytes - b0) / ((Date.now() - t0) / 1000);
    if (gone() || (total - bytes) / Math.max(base, 1) < 3) return false; // nearly done anyway

    const lead = Math.min(64 * MB, Math.max(4 * MB, base * (2 + 3 * answer)));
    const cut = Math.floor((bytes + lead) / MB) * MB;
    if (cut > total - 2 * MIN_SPLIT) return false;
    // Fetched first, so that a limit on connections does not hit it later.
    const want = await Promise.race([fetchBytes(d, info, cut - CHECK, cut), sleep(4000).then(() => null)]);
    if (gone() || !want) return false;
    await dropSide(d);
    const job = (st.job = new Job(copySaver, info, () => report(false), cut, base));
    job.run().catch(() => {});
    const helped = Date.now(), had = bytes;
    while (bytes < cut) {
      await sleep(50);
      if (gone() || job.dead) return false;
    }
    // Did the helpers really bring data, and is the line not slower with them?
    const secs = (Date.now() - helped) / 1000;
    if (![...job.workers].some(w => w.live) || job.got < CHECK) return false;
    if ((job.got + bytes - had) / secs < base * 0.7) return false;

    // Take over the first part from the normal stream.
    const from = [d.target.partFilePath, d.target.path].filter(Boolean);
    let tail = null;
    for (let i = 0; i < 40 && !tail; i++) {
      if (gone() || job.dead) return false;
      for (const f of from) {
        const size = await IOUtils.stat(f).then(x => x.size, () => 0);
        if (size >= cut && (tail = await copyHead(f, job.path, cut).catch(() => null))) break;
      }
      if (!tail) await sleep(50);
    }
    if (gone() || job.dead || !tail) return false;
    const n = Math.min(want.length, tail.length);
    for (let i = 1; i <= n; i++) if (want[want.length - i] !== tail[tail.length - i]) return false;
    return true;
  })().catch(e => (console.error("Tern helpers:", e), false));

  const won = await Promise.race([helpers, running.then(() => false, () => false)]);
  if (!won || over || st.canceled) {
    const job = st.job;
    st.canceled ||= over; // stop helpers that are still going
    await job?.stop(new FallBack("not used"));
    copySaver._ternState = null;
    if (job) await dropSide(d);
    // Gecko may still be busy: just wait for it.
    try {
      return await running;
    } finally {
      saver._ternRace = null;
    }
  }

  st.won = true;
  const { job } = st;
  let shown = Math.min(bytes, job.head) + job.got;
  job.setProgress = (b, t, p) => setProgress((shown = Math.max(shown, Math.min(b, t))), t, p);
  stopOriginal();
  await running.catch(() => {});
  job.headDone();
  try {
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
