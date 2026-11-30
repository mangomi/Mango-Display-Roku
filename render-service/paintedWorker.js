/*
 * A display served by a LIVE portal.
 *
 * Same outside as DisplayWorker - the control channel, the version
 * counter, the long-poll waiters, publishing and R2 all behave
 * identically, so the TV cannot tell which kind of worker it is talking
 * to. Inside, the impersonation is gone:
 *
 *   old: we held the display's socket, intercepted the backend's pushes,
 *        replayed them into inert designer pages through the portal's own
 *        updater functions, and guessed from outside when a repaint had
 *        landed. Every guess eventually shipped a stale screenshot.
 *
 *   now: the portal runs live and owns the socket. It tells us what
 *        changed and that it has finished drawing. We capture and publish.
 *
 * What that deletes: the WebSocket, the UPDATERS map, the warm-page pool,
 * pendingSwipes and the calendar-payload interception, the calendar
 * override file, the settings meta-probe, and the idle probe.
 *
 * The one hard rule it inherits: ONE socket per display identity. The
 * live portal holds it now, so this worker must never open its own - two
 * would fight and the backend would close one of them forever.
 */
const fs = require("fs");
const path = require("path");
const { DisplayWorker } = require("./displayWorker");
const { LivePortal } = require("./livePortal");
const { capturePage, portalFrameOf } = require("./capture");
const nativeWidgets = require("./nativeWidgets");

/* Widgets the DEVICE animates natively from the manifest. A portal clock
 * ticking once a second must never cost a screenshot; the same goes for
 * countdowns and GIFs, which the TV plays from sprite sheets. This is
 * exactly why the signal carries widgetType. */
/* NOT day-rollover: the device draws the clock itself, but midnight also
 * moves the calendar's "today" highlight and its week range, and those
 * are baked into the captured image. Ignoring it left the display showing
 * yesterday until the next catch-up render. */
const DEVICE_DRAWN = new Set(["clock", "countdown", "gif"]);

/* the spinner follows reasonRank: every user-driven render (rank 3)
 * shows it - see renderPages */

/* Changes that are display-wide, not per page. Gesture settings decide
 * which checkboxes exist (targets are extracted per page), overlay
 * settings live in the manifest's display-level effects block - which is
 * read from page 0's capture - and orientation reshapes everything. A
 * single-page capture would publish only part of any of these. */
// "structural" = a layout edit that changed page structure (widget
// deleted + blank page pruned, new page created, background flags):
// page indexes shifted, so every page recaptures
const DISPLAY_WIDE = new Set(["gesture", "overlay", "orientation", "structural"]);
/* longest a single render may hold the fleet's render slot: pages plus
 * sprite filming on a cold container run to ~60s; a hung browser call
 * runs forever */
const CAPTURE_HOLD_MS = 240000;

/* A live portal costs real memory (~a browser tab per display) and holds
 * the display's socket, so it runs ONLY while a TV is actually watching.
 * The channel long-polls about every 55s, so three missed polls means the
 * app has gone - closed, crashed, TV switched off - and the portal should
 * go with it. It reopens on the next poll. */
const PORTAL_IDLE_MS = parseInt(process.env.PORTAL_IDLE_MS || "180000", 10);
const IDLE_SWEEP_MS = 30000;
/* a display's canvas follows the screen size its device reports, at most
 * this often - see noteDeviceSize */
const SIZE_CHANGE_GAP_MS = parseInt(process.env.SIZE_CHANGE_GAP_MS || "60000", 10);
/* how long a live portal may run before it is reopened fresh - see
 * recycleIfOld. Per task: one reopen at a time, spaced. */
const PORTAL_MAX_AGE_MS = parseInt(process.env.PORTAL_MAX_AGE_MS || String(12 * 3600 * 1000), 10);
const RECYCLE_SPACING_MS = parseInt(process.env.RECYCLE_SPACING_MS || "120000", 10);
const recycle = { inFlight: false, lastAt: 0 };

/* iCloud shared-album links are signed for exactly 20 minutes. The portal
 * refetches an album once its links are 18 minutes old - but only for a
 * widget on the page being shown, and this portal is parked on whichever
 * page was captured last. So the worker applies the portal's own rule to
 * every Apple widget on every page (appleAlbumTick), and publishes the
 * new links when they arrive. APPLE_ALBUM_WATCH=off is the lever. */
const APPLE_WATCH = process.env.APPLE_ALBUM_WATCH !== "off";
const APPLE_REFRESH_MS = 18 * 60 * 1000; /* mainController: minutesDifference >= 18 */
const APPLE_WATCH_MS = 30000;
/* a refetch that changed nothing (token being renewed, a failed call) is
 * not asked for again sooner than this */
const APPLE_RETRY_MS = 3 * 60 * 1000;
/* The portal has already emptied the list itself and refetches one slide
 * later. A slide this short or shorter: leave it to the portal - its own
 * call is at most this far away, and asking as well means two fetches and
 * two manifests seconds apart. A longer slide: ask now. Until 2026-11-10
 * this was a flat 30s wait before stepping in, which on an album whose
 * fetch takes ~50s (RK268288529) delivered the new links 10 seconds
 * before the old ones lapsed. */
const APPLE_PORTAL_OWN_MAX_S = 30;
/* ...and if the portal's own call has still not landed by now, ask anyway */
const APPLE_PORTAL_LATE_MS = 19 * 60 * 1000;
/* An album that arrived after the capture was taken has no overlay to
 * put its links in. One capture of that page is asked for, and not again
 * for the same widget and page sooner than this (the scheduled capture
 * comes round by then anyway). */
const APPLE_CAPTURE_RETRY_MS = 20 * 60 * 1000;
/* one look may not run longer than this: a page that has died can leave
 * an evaluate() hanging, and the check must come back for the next portal */
const APPLE_TICK_CAP_MS = 25000;
const isIcloud = (u) => typeof u === "string" && /^https:\/\/[^/]*icloud-content\.com\//i.test(u);

/* one-shot JSON GET; resolves null on transport failure, like fleet's */
function getJson(url) {
  return new Promise((resolve) => {
    const mod = url.startsWith("https:") ? require("https") : require("http");
    const req = mod.get(url, { timeout: 10000 }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          resolve(null);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => resolve(null));
  });
}

class PaintedWorker extends DisplayWorker {
  constructor(opts) {
    super(opts);
    this.portal = null;
    this.captureQueue = new Set(); // page indexes waiting to be captured
    this.captureTimer = null;
  }

  /* the portal owns the socket - see the note at the top of the file */
  connect() {}

  async start() {
    await super.start();
    this.log("painted mode: the portal runs live and owns the socket");
    /* Deliberately NOT opened here. A worker can exist before any TV is
     * watching - the legacy env worker starts at boot, and the fleet
     * keeps workers briefly after a display goes quiet - and a portal
     * with nobody watching is a browser tab and a socket for nothing.
     * First device contact opens it. */
    this.portalIdleSweep = setInterval(() => {
      this.closeIfUnwatched();
      this.recycleIfOld();
      this.followDeviceSize();
    }, IDLE_SWEEP_MS);
    if (APPLE_WATCH) {
      this.appleAsked = new Map(); /* widgetSettingId -> when a refetch was last asked for */
      this.appleCaptureAsked = new Map(); /* "widgetSettingId:page" -> when a capture was last asked for */
      this.appleWatchTimer = setInterval(() => this.appleAlbumTick(), APPLE_WATCH_MS + (this.hash() % 5000));
    }
  }

  /* One look at the portal's Apple albums: ask for a refetch where the
   * links are 18 minutes old, and publish any list that differs from the
   * one on disk. Never while a render, a gesture or a queued capture is
   * in flight - a capture reads the album itself. */
  appleQuiet() {
    if (this.stopped || !this.portal || !this.portal.ready || !this.portal.page) return false;
    if (this.rendering || this.interacting || this.pendingRender) return false;
    if (this.captureQueue.size || this.captureTimer) return false;
    return true;
  }

  async appleAlbumTick() {
    if (!this.appleQuiet() || this.appleTicking) return;
    this.appleTicking = true;
    let cap = null;
    try {
      await Promise.race([
        this.appleAlbumLook(),
        new Promise((_, reject) => {
          cap = setTimeout(() => reject(new Error("no answer from the portal in " + APPLE_TICK_CAP_MS / 1000 + "s")), APPLE_TICK_CAP_MS);
        }),
      ]);
    } catch (e) {
      /* a portal closing under the look is ordinary; say anything else,
       * but not every 30 seconds */
      const quiet = /Target closed|has been closed|Target crashed|Execution context was destroyed|browser has disconnected/i.test(e.message || "");
      if (!quiet && Date.now() - (this.appleComplainedAt || 0) > 10 * 60 * 1000) {
        this.appleComplainedAt = Date.now();
        this.log("apple album check failed:", e.message);
      }
    } finally {
      clearTimeout(cap);
      this.appleTicking = false;
    }
  }

  async appleAlbumLook() {
    const page = this.portal.page;
    const frame = portalFrameOf(page);
    if (!frame) return;
    /* the portal this look began on: a reopened one starts over */
    const same = () => this.appleQuiet() && this.portal.page === page;
    let entries = []; /* one per Apple widget and page, from the last read */
    const read = async () => {
      const all = await frame.evaluate(nativeWidgets.readSlideshowsInPage, {
        maxImages: nativeWidgets.MAX_ROTATION_IMAGES,
        appleOnly: true,
      });
      const byId = new Map();
      (all || []).forEach((o) => {
        if (o && o.apple && !byId.has(o.widgetSettingId)) byId.set(o.widgetSettingId, o);
      });
      entries = (all || []).filter((o) => o && o.apple);
      return byId;
    };
    let albums = await read();
    if (!albums.size) return;
    const now = Date.now();
    const due = [];
    albums.forEach((o, id) => {
      const a = o.apple;
      if (!a.valid || !a.at) return;
      if (a.ageMs < APPLE_REFRESH_MS) return;
      if (a.pending && o.intervalSeconds <= APPLE_PORTAL_OWN_MAX_S && a.ageMs < APPLE_PORTAL_LATE_MS) return;
      if (now - (this.appleAsked.get(id) || 0) < APPLE_RETRY_MS) return;
      due.push(id);
    });
    if (due.length) {
      const before = new Map(due.map((id) => [id, albums.get(id).apple.at]));
      due.forEach((id) => this.appleAsked.set(id, now));
      const asked = await frame.evaluate(nativeWidgets.refreshAppleAlbumsInPage, due);
      this.log(
        "apple album: links are " +
          Math.round(Math.max(...due.map((id) => albums.get(id).apple.ageMs)) / 60000) +
          " min old - asked the portal to refetch widget(s) " + (asked || []).join(","),
      );
      /* the refetch took about a second when watched on production */
      for (let i = 0; i < 15; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        if (!same()) return;
        albums = await read();
        const waiting = (asked || []).filter((id) => albums.has(id) && albums.get(id).apple.at === before.get(id));
        if (!waiting.length) break;
        if (i === 14) this.log("apple album: no new list after 15s for widget(s) " + waiting.join(","));
      }
    }
    if (!same()) return;
    await this.publishAppleAlbums(albums);
    if (!same()) return;
    await this.captureUndrawnAlbums(frame, entries);
  }

  /* The startup gap: a portal's first capture is taken a few seconds
   * after it is ready, and an album whose fetch is slower than that is
   * not there yet - no photos, so no overlay, and nothing asked for
   * another capture until the scheduled one twenty minutes later
   * (RK741124525, production, 2026-11-10: no slideshow from 20:10 to
   * 20:30Z after a scale-in moved it). So: an album the portal now holds,
   * a drawn widget for it on a page, and no slideshow overlay for it in
   * that page's manifest - capture that page. Background work: no
   * spinner, no page steering. */
  async captureUndrawnAlbums(frame, entries) {
    let pageCount = 0;
    try {
      const man0 = JSON.parse(fs.readFileSync(this.manifestFor(this.pageFile(0)), "utf8"));
      pageCount = (man0.pageMeta && man0.pageMeta.pageCount) || 1;
    } catch (e) {
      return; /* nothing published yet */
    }
    const shown = new Map(); /* page -> ids with a slideshow overlay, or null if the page has no manifest */
    const overlaysOf = (i) => {
      if (!shown.has(i)) {
        try {
          const m = JSON.parse(fs.readFileSync(this.manifestFor(this.pageFile(i)), "utf8"));
          shown.set(i, new Set((m.overlays || []).filter((o) => o && o.type === "slideshow").map((o) => o.widgetSettingId)));
        } catch (e) {
          shown.set(i, null);
        }
      }
      return shown.get(i);
    };
    const now = Date.now();
    const cands = [];
    (entries || []).forEach((o) => {
      if (!o.images || !o.images.length) return;
      if (!(o.page >= 0 && o.page < pageCount)) return;
      const on = overlaysOf(o.page);
      if (!on || on.has(o.widgetSettingId)) return;
      const key = o.widgetSettingId + ":" + o.page;
      if (now - (this.appleCaptureAsked.get(key) || 0) < APPLE_CAPTURE_RETRY_MS) return;
      cands.push({ id: o.widgetSettingId, page: o.page });
    });
    if (!cands.length) return;
    const drawn = await frame.evaluate(nativeWidgets.slideshowDrawnInPage, cands);
    const key = (c) => c.id + ":" + c.page;
    const drawnKeys = new Set((drawn || []).map(key));
    /* a widget with no box on its page never gets an overlay: do not
     * measure it again on every look */
    cands.forEach((c) => {
      if (!drawnKeys.has(key(c))) this.appleCaptureAsked.set(key(c), now);
    });
    if (!drawnKeys.size || !this.appleQuiet()) return;
    drawn.forEach((c) => this.appleCaptureAsked.set(key(c), now));
    const pages = [...new Set(drawn.map((c) => c.page))];
    this.log(
      "apple album: widget(s) " + drawn.map((c) => c.id).join(",") +
        " have their album but no slideshow on page(s) " + pages.join(",") + " - capturing",
    );
    for (const pg of pages) this.queueCapture(pg, "data update");
  }

  /* Swap the photo list of each Apple slideshow overlay in the page
   * manifests on disk and publish. The photos are drawn by the device,
   * so nothing has to be rendered: this is a manifest and nothing else. */
  async publishAppleAlbums(albums) {
    let man0;
    try {
      man0 = JSON.parse(fs.readFileSync(this.manifestFor(this.pageFile(0)), "utf8"));
    } catch (e) {
      return; /* nothing published yet: the first capture carries the album */
    }
    const pageCount = (man0.pageMeta && man0.pageMeta.pageCount) || 1;
    const changed = [];
    for (let i = 0; i < pageCount; i++) {
      const file = this.manifestFor(this.pageFile(i));
      let m;
      try {
        m = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch (e) {
        continue;
      }
      let touched = false;
      m.overlays = (m.overlays || []).map((o) => {
        const fresh = o && o.type === "slideshow" ? albums.get(o.widgetSettingId) : null;
        if (!fresh || !fresh.images || !fresh.images.length) return o;
        const next = nativeWidgets.lonePhotoAsPair({
          ...o,
          images: fresh.images,
          intervalSeconds: fresh.intervalSeconds,
          transition: fresh.transition,
        });
        /* judged on the iCloud links alone: a widget that also draws
         * from another source has a queue that changes with every slide,
         * and that is the scheduled capture's business, not this one's */
        const links = (l) => JSON.stringify((l || []).filter(isIcloud));
        if (links(next.images) === links(o.images)) return o;
        touched = true;
        changed.push(o.widgetSettingId + " (" + fresh.images.length + " photos, page " + i + ")");
        return next;
      });
      if (touched) fs.writeFileSync(file, JSON.stringify(m, null, 1));
    }
    if (!changed.length) return;
    this.log("apple album: new links for widget " + changed.join(", ") + " - publishing the manifest");
    await this.publishFromDisk("data update");
  }

  /* A live portal is a browser tab kept open for as long as a TV is
   * watching, and a tab grows with age: the portal keeps adding data
   * (calendar refreshes, weather, photo lists) and Chromium keeps what
   * the page no longer needs. On 2026-09-28 the week-old base task's
   * portals averaged ~380 MB against ~170 MB on a day-old task, which
   * pinned that task at 89% memory and made it refuse every new
   * display. So a portal that has lived PORTAL_MAX_AGE_MS is closed and
   * reopened - exactly what a quiet TV or a task restart already does;
   * the TV keeps its cached pages until the fresh portal renders (Dave,
   * 2026-09-28: 12 h). One at a time per task, spaced, never while a
   * render or a gesture is in flight, and only while a TV is watching
   * (an unwatched portal closes by itself). The re-render it triggers
   * is background work: no spinner, no page steering. */
  recycleIfOld() {
    if (!this.portal || !this.portal.ready || !this.portalOpenedAt) return;
    if (this.rendering || this.interacting || this.pendingRender) return;
    if (this.captureQueue.size || this.captureTimer) return;
    if (Date.now() - this.lastSeen >= PORTAL_IDLE_MS) return; /* closeIfUnwatched's case */
    const age = Date.now() - this.portalOpenedAt;
    if (age < PORTAL_MAX_AGE_MS) return;
    if (recycle.inFlight || Date.now() - recycle.lastAt < RECYCLE_SPACING_MS) return;
    recycle.inFlight = true;
    this.log("portal is " + (age / 3600000).toFixed(1) + "h old - recycling it (memory hygiene)");
    this.recycleReload = true;
    this.reopenPortal("portal recycle")
      .catch((e) => {
        this.recycleReload = false;
        this.log("portal recycle failed:", e.message);
      })
      .finally(() => {
        recycle.inFlight = false;
        recycle.lastAt = Date.now();
      });
  }

  /* Is this worker's portal on its way up? The fleet's admission check
   * asks, so a task takes few new displays while browsers are booting.
   * A parked worker is NOT booting: closeIfUnwatched shut its portal
   * because the TV went quiet, and the worker then lingers for half an
   * hour with no portal at all. Counted as booting, four switched-off
   * TVs closed a task to every new display - three of five production
   * tasks refused for a quarter of an hour that way while nothing was
   * booting (2026-11-20). So: an open in flight counts, and so does a
   * worker whose TV is polling but has no ready portal yet (just
   * claimed, between a close and its reopen, or backed off). */
  booting() {
    if (this.stopped) return false;
    if (this.portal && this.portal.ready) return false;
    if (this.portalOpening) return true;
    return Date.now() - this.lastSeen < PORTAL_IDLE_MS;
  }

  /* The app stopped polling: close the portal, which also hands the
   * display's socket back. Cheap to reopen, and it means a powered-off TV
   * costs nothing. */
  async closeIfUnwatched() {
    if (!this.portal || this.rendering || this.interacting) return;
    const quiet = Date.now() - this.lastSeen;
    if (quiet < PORTAL_IDLE_MS) return;
    this.log("no device contact for " + Math.round(quiet / 1000) + "s - closing the live portal");
    const portal = this.portal;
    this.portal = null;
    this.portalPage = null;
    await portal.close("device stopped polling").catch(() => {});
  }

  /* Close the current portal and boot a fresh one. Chained so two
   * reopens cannot interleave, and portalPage is cleared because a new
   * portal starts on page 0. */
  /* The portal announces that the orientation changed, not what it is;
   * the backend record has the value. When the geometry actually changes
   * the live portal must be reopened - its viewport and URL both follow
   * it - and every page recaptured. Otherwise it is an ordinary
   * display-wide recapture. */
  async refreshOrientation(reason) {
    let orientation = null;
    try {
      const r = await getJson(this.env.apiBase + "mirrors/deviceId/" + encodeURIComponent(this.deviceId));
      const o = r && r.object;
      if (o) orientation = parseInt(o.mirrorOrientation, 10) || 0;
    } catch (e) {
      this.log("orientation lookup failed:", e.message);
    }
    if (orientation !== null && this.applyOrientation(orientation)) {
      const d = this.display;
      this.log(
        "orientation -> rotation " + d.rotation + " (canvas " + d.canvasW + "x" + d.canvasH +
          ", out " + d.outW + "x" + d.outH + ") - reopening the portal",
      );
      await this.reopenPortal("orientation change");
    }
    this.log("change: " + reason + " - capturing every page");
    this.queueCapture(null, reason);
  }

  /* Safety net for marquees that start AFTER the still was taken.
   *
   * The scroll directive decides "does this overflow?" from a single
   * measurement, and the widget's font-size pass, late data or a loading
   * image can make the content overflow moments later. The directive only
   * ever writes the running marquees into window.mmScrollCells - it does
   * not signal painted mode - so a list that began scrolling five seconds
   * after our capture stayed a static picture on the TV until something
   * unrelated changed on that page (external tester, 2026-09-02). Portal
   * PR #71 fixes the measurement itself; this covers any remaining late
   * start whatever its cause: one look at the running set a moment after
   * each capture, and a quiet re-capture if it changed. */
  async armLateMarqueeCheck() {
    if (!this.portal || !this.portal.ready || !this.portal.page) return;
    const sig = async () =>
      this.portal.page.evaluate(() =>
        (window.mmScrollCells || [])
          .filter((c) => c && c.el && document.documentElement.contains(c.el))
          .map((c) => [c.widgetId, c.date, Math.round(c.boxHeight), Math.round(c.innerHeight), c.speed].join(":"))
          .sort()
          .join("|"),
      );
    const before = await sig().catch(() => null);
    if (before === null) return;
    if (this.lateMarqueeTimer) clearTimeout(this.lateMarqueeTimer);
    this.lateMarqueeTimer = setTimeout(async () => {
      this.lateMarqueeTimer = null;
      const after = await sig().catch(() => null);
      if (after === null || after === before) return;
      if (after === this.lateMarqueeSig) return; /* already re-captured for this set */
      this.lateMarqueeSig = after;
      this.log("change: a marquee started after the capture - capturing every page (late marquee)");
      this.queueCapture(null, "late marquee");
    }, 1500);
  }

  reopenPortal(why) {
    this.portalReopen = (this.portalReopen || Promise.resolve())
      .catch(() => {})
      .then(async () => {
        const stale = this.portal;
        this.portal = null;
        this.portalPage = null;
        if (stale) await stale.close(why).catch(() => {});
        await this.openPortal();
      });
    return this.portalReopen;
  }

  /* The device says how big its screen is on every poll, and that used
   * to be read once, when the worker was built. An Echo Show that was
   * upright at its first launch and landscape at the next kept its
   * portrait canvas - a strip down the middle of the screen - until the
   * worker happened to be rebuilt by half an hour of silence or a deploy
   * (ET975358393, production, 2026-11-22). So a poll that reports a
   * different screen changes the working geometry here, through the same
   * applyOrientation the orientation setting uses, and says whether the
   * canvas changed; handleWait then reopens the portal at it.
   *
   * Not while a portal is booting (closing a browser under its own boot
   * is a failed open and a back-off) and not while a capture is in
   * flight or queued. At most one change per SIZE_CHANGE_GAP_MS, so a
   * device that cannot make up its mind costs one portal boot a minute,
   * not one per poll - except on an app launch, which is a person asking
   * and is already held to one per LAUNCH_HOLD_MS. Roku and Apple TV send
   * one size for a whole session, so for them this never fires.
   *
   * A size that could not be taken yet is remembered (wantedSize) and
   * retried by the idle sweep: a quiet display's next poll can be a
   * minute away, which is a long time to look at the wrong shape (seen
   * on the test service, 2026-11-22). */
  noteDeviceSize(w, h, launching) {
    if (this.stopped || !(w >= 200 && h >= 200 && w <= 8192 && h <= 8192)) return false;
    if (w === this.deviceOut.w && h === this.deviceOut.h) {
      this.wantedSize = null;
      return false;
    }
    this.wantedSize = { w, h };
    return this.takeWantedSize(launching);
  }

  takeWantedSize(launching) {
    if (this.stopped || !this.wantedSize) return false;
    const { w, h } = this.wantedSize;
    const dev = this.deviceOut;
    if (this.portalOpening || (this.portal && !this.portal.ready)) return false;
    if (this.rendering || this.pendingRender || this.captureQueue.size || this.captureTimer) return false;
    const now = Date.now();
    if (!launching && now - (this.sizeChangedAt || 0) < SIZE_CHANGE_GAP_MS) {
      if (now - (this.sizeHeldLogAt || 0) >= SIZE_CHANGE_GAP_MS) {
        this.sizeHeldLogAt = now;
        this.log("device reports " + w + "x" + h + " but its size changed " + Math.round((now - this.sizeChangedAt) / 1000) + "s ago - holding " + dev.w + "x" + dev.h + " for now");
      }
      return false;
    }
    this.sizeChangedAt = now;
    this.wantedSize = null;
    this.deviceOut = { w, h };
    const changed = this.applyOrientation(this.orientation);
    const d = this.display;
    this.log(
      "device now reports " + w + "x" + h + " (was " + dev.w + "x" + dev.h + ") - canvas " + d.canvasW + "x" + d.canvasH +
        ", rotation " + d.rotation + (changed ? "" : " (geometry unchanged)"),
    );
    return changed;
  }

  /* a ready portal at the old size: reopen it at the new one - a fresh
   * portal captures every page. On a launch poll this IS the launch's
   * reload. */
  reopenAtNewSize(launchFresh) {
    if (launchFresh) this.launchReload = true;
    this.log("reopening the portal at the device's new size");
    this.reopenPortal("device size change").catch((e) => {
      this.log("reopen for the new device size failed:", e.message);
      this.launchReload = false;
      this.queueCapture(null, launchFresh ? "app launch" : "device size change");
    });
  }

  /* the idle sweep's retry of a size noteDeviceSize could not take yet;
   * only while the TV is polling - a closed portal opens at the new size
   * by itself on the next poll */
  followDeviceSize() {
    if (!this.wantedSize || Date.now() - this.lastSeen >= PORTAL_IDLE_MS) return;
    if (this.takeWantedSize(false) && this.portal) this.reopenAtNewSize(false);
  }

  /* Any device contact means a TV is watching: make sure the portal is
   * up. handleWait runs on every poll, so this is the reopen path too. */
  handleWait(u, res, req) {
    const launching = u.searchParams.get("launch") === "1";
    /* Launch polls can arrive in a tight loop (a TV re-entering pairing,
     * a crash loop): everything below that costs something - the log
     * line, the spinner flip, a portal reload - happens at most once per
     * LAUNCH_HOLD_MS, the rest are ordinary polls. */
    const LAUNCH_HOLD_MS = 20000;
    const launchFresh = launching && Date.now() - (this.lastLaunchAt || 0) > LAUNCH_HOLD_MS;
    if (launchFresh) {
      this.lastLaunchAt = Date.now();
      /* the channel reports WHY the previous run ended (GetLastExitInfo,
       * Roku OS 13+): crash vs low-memory kill vs the OS's ~2h idle
       * auto-exit vs a person pressing Home. Logged next to the poll
       * history, which already gives each session's start and duration. */
      const lastExit = u.searchParams.get("lastexit");
      if (lastExit) {
        const at = u.searchParams.get("lastexitat");
        this.log("app launch: previous session ended '" + lastExit + "'" + (at ? " at " + at : ""));
      }
      /* The Roku screensaver is the channel's own scene in a second
       * package, and looks the same once a page is up. It names itself
       * on its launch poll so a display's log says which of the two the
       * household is running; the channel sends nothing. */
      const client = (u.searchParams.get("client") || "").replace(/[^\w-]/g, "").slice(0, 24);
      if (client) this.log("app launch: client '" + client + "'");
      /* The app just started and is showing whatever it cached - old
       * layouts, old events - while a fresh portal boots and renders.
       * Raise the spinner NOW, before this very reply goes out, so the
       * user sees the display is fetching rather than done. It clears
       * when the launch render publishes (clearBusySoon); interacting
       * keeps the janitor from clearing it during the portal boot,
       * when nothing is rendering yet. */
      /* no spinner while the portal is backed off: it would clear on the
       * same tick, and every flip answers the held poll early */
      if (!(this.portalBlockedUntil && Date.now() < this.portalBlockedUntil)) {
        this.setBusy(true, "app launch");
        this.interacting = true;
      }
    }
    /* before the portal is looked at: one opened below must be opened at
     * the screen the device has now */
    const resized = this.noteDeviceSize(
      parseInt(u.searchParams.get("w") || "0", 10),
      parseInt(u.searchParams.get("h") || "0", 10),
      launchFresh,
    );
    if (!this.portal) {
      /* cold launch: the portal was closed (app off for more than a few
       * minutes). The reload it is about to announce IS this launch, so
       * label it accordingly - rank 3, spinner, staged, not preemptible. */
      if (launchFresh) this.launchReload = true;
      const backedOff = this.portalBlockedUntil && Date.now() < this.portalBlockedUntil;
      if (!backedOff || Date.now() - (this.lastBackoffLogAt || 0) > 30000) {
        this.openPortal().catch((e) => {
          if (backedOff) this.lastBackoffLogAt = Date.now();
          this.log("live portal failed to open:", e.message);
          if (launchFresh) {
            this.interacting = false;
            this.setBusy(false, "portal failed to open");
          }
        });
      }
    } else if (resized) {
      /* the portal is ready: noteDeviceSize refuses while one is booting */
      this.reopenAtNewSize(launchFresh);
    } else if (launchFresh && (this.portalOpening || !this.portal.ready)) {
      /* the portal is still booting for an earlier poll: reloading it
       * now would close the browser under that boot ("Target page,
       * context or browser has been closed") and every launch poll in a
       * loop would do it again. Its own reload announcement is the
       * launch render. */
      this.log("app launch: portal is still opening - waiting for it");
      this.launchReload = true;
    } else if (launchFresh) {
      /* The app restarted. Recapturing what the portal currently shows is
       * not enough: a portal left open from the previous session holds
       * that session's state - a calendar someone swiped three months
       * ahead, a stepped page - and the user would relaunch into it
       * (Dave, 2026-08-30). Reload the portal from scratch so a launch
       * always shows the display as the portal freshly renders it.
       *
       * Guarded by age: duplicate launch polls, or an app crash-looping,
       * must not thrash the portal. A portal that has just booted is
       * already fresh, so recapture instead. */
      const age = Date.now() - (this.portalOpenedAt || 0);
      if (age > 20000) {
        this.log("app launch: reloading the portal from scratch");
        this.launchReload = true;
        this.reopenPortal("app launch").catch((e) => {
          this.log("launch reload failed:", e.message);
          this.launchReload = false;
          this.queueCapture(null, "app launch");
        });
      } else {
        this.log("app launch: portal is " + Math.round(age / 1000) + "s old - recapturing every page");
        this.queueCapture(null, "app launch");
      }
    }
    return super.handleWait(u, res, req);
  }

  /* the portal reports layout changes itself - nothing to poll for */
  probePageSettings() {}

  timezoneFile() {
    return path.join(this.dir, "timezone");
  }

  savedTimezone() {
    try {
      const tz = fs.readFileSync(this.timezoneFile(), "utf8").trim();
      return tz || null;
    } catch (e) {
      return null;
    }
  }

  /* Serialises opening. Two callers arriving while this.portal is null -
   * a poll and an /interact during a reopen, say - would each build a
   * portal, and two portals for one display means two backend sockets,
   * one of which the backend closes forever. */
  /* "portal never signalled ready" hit four displays in one week (and a
   * tester for 30 minutes on 2026-09-05) and the worker only ever retried
   * on the next catch-up. Now a failed open is escalated: the browser is
   * killed outright (a close that hangs is the usual shape), the next
   * attempt waits 30s, then 2 min, then 10 min, and after three failures
   * in a row the worker is marked unhealthy so /healthz and the
   * UnhealthyWorkers metric can say so. The portal's last console lines
   * are logged with the failure so the cause is in the log, not lost. */
  async openPortal() {
    if (this.portal && this.portal.ready) return this.portal;
    if (this.portalOpening) return this.portalOpening;
    if (this.portalBlockedUntil && Date.now() < this.portalBlockedUntil) {
      throw new Error("portal open backed off for " + Math.round((this.portalBlockedUntil - Date.now()) / 1000) + "s after " + this.portalFailures + " failure(s)");
    }
    this.portalOpening = this.openPortalOnce()
      .then((p) => {
        if (this.portalFailures) this.log("portal open recovered after " + this.portalFailures + " failure(s)");
        this.portalFailures = 0;
        this.portalBlockedUntil = 0;
        this.unhealthy = false;
        return p;
      })
      .catch(async (e) => {
        this.portalFailures = (this.portalFailures || 0) + 1;
        const stale = this.portal;
        this.portal = null;
        if (stale) {
          const tail = stale.consoleTail ? stale.consoleTail() : [];
          if (tail.length) this.log("portal console before the failure:", tail.join(" || ").slice(0, 1500));
          await stale.kill("open failed").catch(() => {});
        }
        const backoff = [30000, 120000, 600000][Math.min(this.portalFailures - 1, 2)];
        this.portalBlockedUntil = Date.now() + backoff;
        if (this.portalFailures >= 3) this.unhealthy = true;
        this.log("portal open failed (" + this.portalFailures + " in a row): " + e.message + " - next attempt in " + backoff / 1000 + "s" + (this.unhealthy ? " - worker UNHEALTHY" : ""));
        throw e;
      })
      .finally(() => {
        this.portalOpening = null;
      });
    return this.portalOpening;
  }

  async openPortalOnce() {
    if (this.portal && this.portal.ready) return this.portal;
    const openWith = async (timezoneId) => {
      this.portal = new LivePortal({
        portalBase: this.env.portalBase,
        major: this.display.major,
        minor: this.display.minor,
        deviceId: this.display.deviceId,
        canvasW: this.display.canvasW,
        canvasH: this.display.canvasH,
        outW: this.display.outW,
        outH: this.display.outH,
        embed: this.display.rotation !== 0,
        timezoneId,
        log: (...a) => this.log(...a),
        onChange: (message) => this.onPortalChange(message),
      });
      await this.portal.open();
    };
    await openWith(this.savedTimezone());
    /* The display's timezone is IN the widget list the portal just
     * loaded, but the browser's zone must be set before the page exists
     * - so the first boot ever learns it, persists it, and reopens once
     * in the right zone. Every later open starts correct. */
    const zones = await this.portal.timezones();
    if (zones && zones.display && zones.display !== zones.effective) {
      this.log("portal timezone: display is " + zones.display + ", page ran in " + zones.effective + " - reopening in the display's zone");
      try {
        fs.writeFileSync(this.timezoneFile(), zones.display);
      } catch (e) {}
      const stale = this.portal;
      this.portal = null;
      await stale.close("timezone correction").catch(() => {});
      await openWith(zones.display);
      const check = await this.portal.timezones();
      if (check && check.display && check.display !== check.effective) {
        /* unknown zone name: stay up rather than loop - dates follow the
         * container's clock until the zone is fixed in settings */
        this.log("portal timezone: '" + check.display + "' did not take (page runs in " + check.effective + ") - continuing");
      }
    }
    /* how long this portal has been up, so a launch can tell a stale
     * session's portal from one that just booted for this very launch */
    this.portalOpenedAt = Date.now();
    /* No direct startup render: the portal's reload announcement queues
     * it through onPortalChange like every other capture. A second
     * renderAll here doubled every boot. */
    return this.portal;
  }

  /* A relayout may carry a CHANGED display timezone (the user edited it
   * in settings). Persist and close; the TV's next poll reopens the
   * portal in the new zone and its boot re-renders everything. */
  async checkPortalTimezone() {
    if (!this.portal || !this.portal.ready || this.rendering) return;
    const zones = await this.portal.timezones();
    if (!zones || !zones.display || zones.display === zones.effective) return;
    this.log("portal timezone changed to " + zones.display + " (page runs in " + zones.effective + ") - closing to reopen in the new zone");
    try {
      fs.writeFileSync(this.timezoneFile(), zones.display);
    } catch (e) {}
    const stale = this.portal;
    this.portal = null;
    this.portalPage = null;
    await stale.close("timezone changed").catch(() => {});
  }

  /* ---- the portal tells us something changed --------------------------
   * Everything that reaches the screen comes through here: backend
   * pushes, layout edits, the portal's own midnight rollover, and its
   * self-initiated refreshes - which the old architecture could not see
   * at all. */
  /* Diagnostic (2026-09-15, tvOS report): after a "layout/widget" signal
   * that names widgets, log what the live portal holds for each - the
   * model's xPos/yPos (MainCtrl scope) and the DOM box - so a move that
   * the page never applied is visible in the log next to the capture. */
  logWidgetGeometry(ids, pageIndex) {
    if (!this.portal || !this.portal.page || !ids || !ids.length) return;
    setTimeout(() => {
      this.portal.page
        .evaluate(
          ({ ids, pageIndex }) => {
            const ctl = document.querySelector('[ng-controller="MainCtrl"]');
            const sc = ctl && window.angular ? window.angular.element(ctl).scope() : null;
            const pg = typeof pageIndex === "number" ? pageIndex : sc && typeof sc.quoteIndex === "number" ? sc.quoteIndex : 0;
            const out = ids.map((id) => {
              const el = document.getElementById(id + "_" + pg);
              const r = el ? el.getBoundingClientRect() : null;
              let model = null;
              try {
                const g = sc && sc.groups && sc.groups[pg];
                const w = g && (g.widgets || []).find((x) => String(x.widgetSettingId) === String(id));
                if (w) model = { x: Math.round(w.xPos), y: Math.round(w.yPos), w: Math.round(w.width), h: Math.round(w.height) };
              } catch (e) {}
              return id + ": model " + (model ? JSON.stringify(model) : "none") + " dom " + (r ? JSON.stringify({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }) : "none") + (el && el.style ? " inline(" + el.style.left + "," + el.style.top + ")" : "");
            });
            return out;
          },
          { ids, pageIndex },
        )
        .then((lines) => this.log("widget geometry after layout/widget (page " + pageIndex + "): " + lines.join(" | ")))
        .catch(() => {});
    }, 800);
  }

  onPortalChange(message) {
    this.lastSignalAt = Date.now();
    const type = message.widgetType;
    if (message.source === "layout" && type === "widget" && message.widgetSettingId) {
      const ids = Array.isArray(message.widgetSettingId) ? message.widgetSettingId : [message.widgetSettingId];
      this.logWidgetGeometry(ids.map(String), typeof message.pageIndex === "number" ? message.pageIndex : this.portalPage);
    }
    /* The backend's reset deletes the display and tells the portal
     * (socket resetDevice); the portal's handler only toasts, and in
     * painted mode also raises this signal. Until 2026-09-05 nothing
     * here listened, so a reset display kept rendering until the
     * channel was relaunched. */
    if (message.source === "socket" && type === "reset") {
      this.log("change: socket/reset - the display was reset, sending the device back to pairing");
      this.unpair().catch((e) => this.log("unpair failed:", e.message));
      return;
    }
    if (type && DEVICE_DRAWN.has(type)) {
      this.log("change: " + message.source + "/" + type + " - device draws this, no capture");
      return;
    }
    if (message.source === "page") {
      /* We caused this: gotoPage reports when the new page has drawn, and
       * the call that asked for it is already awaiting that. Treating it
       * as a change to capture made the worker step pages, see the
       * signal, and step again - forever. */
      return;
    }
    /* A gesture we dispatched redraws the portal, and THIS announcement
     * is that redraw. Same capture as any other signal - only the reason
     * differs: "interaction" publishes imageOnly, so the TV swaps just
     * the page image instead of rebuilding every native layer (which
     * restarts GIFs and blanks them while sheets reload). A reload
     * outranks it: that is a fresh start, handled below as one. */
    if (this.gestureInFlight && message.source !== "reload") {
      this.gestureInFlight = false;
      const page = typeof message.pageIndex === "number" ? message.pageIndex : null;
      this.log("change: " + message.source + "/" + (type || "?") + " - the dispatched gesture's redraw");
      this.queueCapture(page, "interaction");
      return;
    }
    if (message.source === "reload") {
      /* the first one is the portal booting; later ones mean someone
       * applied a new layout, which IS worth showing a spinner for */
      /* a reload we asked for on app launch is a launch, not a relayout:
       * rank 3 (spinner, not preemptible) and no page mirroring - the TV
       * starts on page 0 by itself */
      const launchBoot = this.launchReload === true;
      this.launchReload = false;
      /* a reopen we did for age (recycleIfOld) is background work (rank
       * 1): no spinner, no page steering, every page recaptured quietly */
      const recycleBoot = this.recycleReload === true;
      this.recycleReload = false;
      const reason = launchBoot ? "app launch" : recycleBoot ? "portal recycle" : this.sawFirstReload ? "layout change" : "startup";
      /* a user-driven reload (relayout, page add/reorder/delete) boots
       * the portal onto a page - usually the first. The TV mirrors it
       * (Dave 2026-08-28: "whatever page the portal lands on needs to
       * reflect on the Roku side"), and that page is captured and
       * published FIRST so the user sees it in seconds while the rest
       * render behind it. Background reloads (startup) leave the TV
       * alone - nobody is watching an edit then. */
      const landing = typeof message.pageIndex === "number" ? message.pageIndex : 0;
      /* Whatever page the portal landed on is captured and published
       * FIRST, with the rest following moments later. On a launch that
       * means the TV replaces its cached picture seconds after the
       * portal boots instead of waiting out every page (Dave,
       * 2026-08-30). */
      this.priorityPage = landing;
      /* Only a user-driven relayout also steers the TV to that page: on
       * a launch the TV starts on page 0 by itself. */
      if (this.sawFirstReload && !launchBoot && !recycleBoot) {
        this.pendingShowPage = landing;
        this.showPageUntil = Date.now() + 15000;
      }
      this.sawFirstReload = true;
      /* a relayout (or a portal self-reload) starts over on page 0, so
       * whatever page we last stepped to is no longer where the portal is.
       * It also supersedes any gesture in flight - the fresh start's
       * capture-everything covers the gesture's result too. */
      this.portalPage = null;
      this.gestureInFlight = false;
      /* a relayout may carry a changed display timezone (no-op during
       * boot: the portal is not ready yet and openPortal reconciles) */
      this.checkPortalTimezone().catch(() => {});
      /* A self-reload is also how an orientation change arrives: the
       * portal reloads into (or out of) its rotation host BEFORE its
       * "orientation" signal can be delivered, so that signal is never
       * seen (2026-09-02: the record said rotated, the worker still
       * rendered landscape, the display froze). Re-read the record on
       * every reload after boot; refreshOrientation reopens the portal
       * only if the geometry actually changed, then captures. */
      if (!launchBoot && reason !== "startup") {
        this.refreshOrientation(reason).catch((e) => {
          this.log("orientation check failed:", e.message);
          this.queueCapture(null, reason);
        });
        return;
      }
      this.log("change: full reload - capturing every page (" + reason + ")");
      this.queueCapture(null, reason);
      return;
    }
    /* The date changing affects EVERY page that shows one, not just the
     * page the portal happens to be on. */
    if (type === "day-rollover") {
      this.log("change: day rollover - capturing every page");
      this.queueCapture(null, "midnight");
      return;
    }
    if (type === "orientation") {
      this.refreshOrientation("orientation settings").catch((e) =>
        this.log("orientation refresh failed:", e.message),
      );
      return;
    }
    if (type && DISPLAY_WIDE.has(type)) {
      this.log("change: " + type + " settings - capturing every page");
      this.queueCapture(null, type + " settings");
      return;
    }
    /* the portal reports the page each changed widget LIVES on
     * (pageIndexes); older signals carry only the visible page */
    const pages =
      Array.isArray(message.pageIndexes) && message.pageIndexes.length
        ? message.pageIndexes.filter((p) => typeof p === "number")
        : typeof message.pageIndex === "number"
          ? [message.pageIndex]
          : [null];
    const label = pages.length && pages[0] !== null ? pages.join(",") : "?";
    this.log("change: " + message.source + "/" + (type || "page") + " on page " + label);
    /* a layout edit navigates the portal to the page being edited; the
     * published manifest carries that page so the TV mirrors it - the
     * user watches the page they are changing (Dave, 2026-08-28) */
    if (message.source === "layout" && typeof message.pageIndex === "number") {
      this.priorityPage = message.pageIndex;
      this.pendingShowPage = message.pageIndex;
      /* sticky for a window, not one publish: the layout save drags
       * trailing socket ticks behind it (calendar/todo refreshes) that
       * republish within the second, and the TV's single fetch sees
       * whichever manifest is newest - a one-shot flag lost the race.
       * 45s: a structural burst (new page -> capture-all with films)
       * spreads its publishes over ~20-40s and outlived 15s */
      this.showPageUntil = Date.now() + 45000;
    }
    const reason = message.source + (type ? ":" + type : "");
    if (!pages.length) this.queueCapture(null, reason);
    for (const page of pages) this.queueCapture(page, reason);
  }

  /* User-driven work outranks background work: the rank decides which
   * reason labels a coalesced capture (spinner + updateReason follow
   * it), and whether an in-flight render is worth preempting. */
  reasonRank(reason) {
    if (!reason) return 1;
    if (
      reason.startsWith("layout") ||
      reason === "interaction" ||
      reason === "app launch" ||
      reason.endsWith(" settings")
    ) {
      return 3;
    }
    if (reason.startsWith("socket:")) return 2;
    return 1; /* startup, scheduled, midnight, probes */
  }

  /* A burst of signals should cost one capture, not one each. */
  queueCapture(pageIndex, reason) {
    this.lastCaptureRequestAt = Date.now(); /* the health check compares this with lastPublishAt */
    const fresh = this.captureQueue.size === 0;
    if (pageIndex === null) this.captureQueue.add("*");
    else this.captureQueue.add(pageIndex);
    /* coalesced bursts keep the HIGHEST-ranked reason - a user edit
     * arriving among socket ticks must not be relabeled as background
     * (it lost its spinner and its showPage semantics that way) */
    if (fresh || this.reasonRank(reason) >= this.reasonRank(this.captureReason)) {
      this.captureReason = reason;
    }
    /* a user-driven change does not wait behind a background render:
     * the render in flight is told to stop after its current page and
     * the queue reruns immediately (its remaining pages re-render on
     * the next catch-up anyway) */
    if (this.rendering && this.reasonRank(reason) > (this.renderRank || 3)) {
      this.abortRender = true;
      this.log("preempting in-flight render for '" + reason + "'");
    }
    if (this.captureTimer) clearTimeout(this.captureTimer);
    this.captureTimer = setTimeout(() => {
      this.captureTimer = null;
      this.runCapture().catch((e) => this.log("capture failed:", e.message));
    }, 400);
  }

  async runCapture() {
    /* captures are starting: `rendering` takes over guarding the busy
     * janitor from here, so the launch hold (see handleWait) can end */
    this.interacting = false;
    if (this.rendering) {
      this.pendingRender = true;
      return;
    }
    const pages = this.captureQueue.has("*") ? null : [...this.captureQueue].sort();
    this.captureQueue.clear();
    const reason = this.captureReason || "change";
    const priority = typeof this.priorityPage === "number" ? this.priorityPage : null;
    this.priorityPage = null;
    if (pages === null) return this.renderAll(reason, priority);
    return this.renderPages(pages, reason, priority);
  }

  /* ---- capturing ------------------------------------------------------ */

  async capturePageIndex(index, deferFilming) {
    const manifest = await capturePage(this.portal.page, {
      out: this.pageFile(index),
      deviceId: this.display.deviceId,
      url: this.portal.url(),
      width: this.display.canvasW,
      height: this.display.canvasH,
      rotation: this.display.rotation,
      outWidth: this.display.outW,
      outHeight: this.display.outH,
      state: { noAnimStyle: null },
      apiBase: this.env.apiBase,
      pageIndex: index,
      deferFilming: deferFilming === true,
      /* did a photo the portal painted really arrive? (livePortal) */
      imageLoad: (url) => this.portal.imageLoad(url),
    });
    if (manifest && manifest.filmPending) this.filmPages.add(index);
    return manifest;
  }

  async renderPages(indexes, reason, priorityPage) {
    if (!this.portal || !this.portal.ready) return;
    this.rendering = true;
    this.renderRank = this.reasonRank(reason);
    this.abortRender = false;
    let aborted = false;
    /* pages whose sprite sheets still need filming; capturePageIndex
     * fills this when it defers */
    this.filmPages = new Set();
    /* The spinner means "the change YOU made is being applied", so it
     * belongs to user-initiated work only: a gesture on the TV, or an
     * edit someone just made in the webapp. Data arriving on its own -
     * weather, quotes, a calendar syncing from Google - must stay silent,
     * or the display spins at people all day for changes they did not
     * make. It also has nowhere sensible to point: the spinner sits on
     * the widget a gesture touched, and background updates have no
     * gesture, so it fell back to the middle of the screen. */
    if (this.renderRank >= 3) this.setBusy(true, reason);
    const tWait = Date.now();
    const release = await this.gate.acquire();
    if (Date.now() - tWait > 15000) {
      this.log("waited " + Math.round((Date.now() - tWait) / 1000) + "s for the render slot (" + reason + ")");
    }
    const t0 = Date.now();
    /* The render slot is shared by every display on this task. A capture
     * that never returns holds it forever and every other display stops
     * publishing: on 2026-09-05 the Apple TV's browser page crashed, the
     * next capture hung on the dead page, and for 40 minutes no display
     * on the fleet got a new page - a tester's new Roku sat on the
     * pairing screen with a claimed display behind it. So the work runs
     * against a deadline, and a capture that misses it, or dies with the
     * browser, gives the slot back and gets a fresh portal. */
    const work = async () => {
      /* Staged publish: when one page is what the user is (about to be)
       * looking at, capture and publish IT first - the manifest's
       * pageMeta comes from the fresh capture so page counts are right
       * immediately, other pages ride one version stale for the seconds
       * until stage two lands, and the TV is parked on the fresh page
       * anyway (showPage + 30s dwells make the stale window unreachable
       * in practice). */
      let remaining = indexes;
      if (
        typeof priorityPage === "number" &&
        indexes.length > 1 &&
        indexes.includes(priorityPage)
      ) {
        if (priorityPage !== this.portalPage) {
          await this.portal.gotoPage(priorityPage);
          this.portalPage = priorityPage;
        }
        await this.capturePageIndex(priorityPage, true);
        /* the jump instruction must outlive however long this render
         * queued and however long the rest takes: slide its window at
         * every publish instead of trusting the arm-time clock */
        if (typeof this.pendingShowPage === "number") this.showPageUntil = Date.now() + 15000;
        await this.publishFromDisk(reason);
        this.log(
          "captured page " + priorityPage + " first in " + (Date.now() - t0) + "ms (" + reason + ", staged)",
        );
        /* the page the user cares about is up: the spinner's promise is
         * kept, the rest happens quietly */
        this.clearBusySoon(true);
        remaining = indexes.filter((i) => i !== priorityPage);
      }
      for (const index of remaining) {
        if (this.abortRender) {
          aborted = true;
          break;
        }
        if (index !== this.portalPage) {
          await this.portal.gotoPage(index);
          this.portalPage = index;
        }
        await this.capturePageIndex(index, true);
      }
      if (aborted) {
        /* no publish: the preempting render follows in milliseconds and
         * publishes everything, including whatever landed on disk here */
        this.log("render preempted after " + (Date.now() - t0) + "ms (" + reason + ") - rerunning queue");
      } else {
        if (typeof this.pendingShowPage === "number") this.showPageUntil = Date.now() + 15000;
        await this.publishFromDisk(reason);
        this.log("captured page(s) " + indexes.join(",") + " in " + (Date.now() - t0) + "ms (" + reason + ")");
        this.armLateMarqueeCheck().catch(() => {});

        /* The page is on screen; now pay for the animations. Filming a
         * fresh cell geometry is tens of seconds, which is why it did
         * not block the publish above - nobody is waiting on this. */
        const toFilm = [...this.filmPages];
        this.filmPages.clear();
        for (const index of toFilm) {
          if (this.abortRender) break;
          const f0 = Date.now();
          if (index !== this.portalPage) {
            await this.portal.gotoPage(index);
            this.portalPage = index;
          }
          await this.capturePageIndex(index, false);
          await this.publishFromDisk("sprite film");
          this.log("filmed sprites for page " + index + " in " + (Date.now() - f0) + "ms");
        }
      }
    };
    let deadlineTimer = null;
    const deadline = new Promise((_, reject) => {
      deadlineTimer = setTimeout(
        () => reject(new Error("capture held the render slot for " + CAPTURE_HOLD_MS / 1000 + "s")),
        CAPTURE_HOLD_MS,
      );
    });
    const running = work();
    running.catch(() => {}); /* a late failure after the deadline won is logged below, not unhandled */
    let dead = false;
    try {
      await Promise.race([running, deadline]);
    } catch (e) {
      this.log("capture FAILED:", e.message);
      dead = /Target crashed|Target closed|has been closed|browser has disconnected|held the render slot/i.test(e.message || "");
    }
    clearTimeout(deadlineTimer);
    if (dead) {
      /* closing the browser makes every hung call inside reject, so the
       * old work cannot come back later and publish over a fresh portal */
      this.log("portal is dead or stuck - closing it and starting over");
      if (this.portal) await this.portal.close("capture failed").catch(() => {});
      this.filmPages = new Set();
    }
    release();
    this.rendering = false;
    this.abortRender = false;
    if (dead) {
      this.openPortal()
        .then(() => this.queueCapture(null, "portal restart"))
        .catch((e) => this.log("portal restart failed:", e.message));
    }
    if (!aborted) this.clearBusySoon();
    if (this.pendingRender) {
      this.pendingRender = false;
      this.runCapture().catch(() => {});
    }
  }

  async renderAll(reason, priorityPage) {
    if (!this.portal || !this.portal.ready) return;
    const count = await this.portal.pageCount();
    const all = [];
    for (let i = 0; i < count; i++) all.push(i);
    return this.renderPages(all, reason, priorityPage);
  }

  /* the scheduled catch-up: cheap insurance against a signal we never got */
  async doRender(reason) {
    if (!this.portal || !this.portal.ready) {
      /* Nobody is watching: the portal stays closed. closeIfUnwatched
       * shut it because the TV went quiet, and the twenty-minute and
       * midnight timers used to boot a browser here only for the idle
       * sweep to close it again half a minute later - about 800 of
       * production's 3,300 portal boots a day (2026-11-20), each one CPU
       * and a booting slot that the task's admission check then held
       * against displays somebody was actually waiting on. Nothing is
       * owed to a TV that is off: its next poll opens the portal
       * (handleWait), and a fresh portal captures every page. */
      const quiet = Date.now() - this.lastSeen;
      if (quiet >= PORTAL_IDLE_MS) {
        return this.log("catch-up (" + reason + ") skipped - no device contact for " + Math.round(quiet / 1000) + "s, the portal stays closed");
      }
      try {
        await this.openPortal();
        return;
      } catch (e) {
        return this.log("catch-up render could not open the portal:", e.message);
      }
    }
    return this.renderAll(reason);
  }

  clearBusySoon(force) {
    if (!this.busy) return;
    const held = Date.now() - this.busySince;
    const clear = () => {
      /* force: a staged publish already put the page the user cares
       * about on screen - the spinner's promise is kept even though the
       * remaining pages are still rendering */
      if (force || (!this.rendering && !this.pendingRender)) {
        this.setBusy(false, force ? "priority page published" : "capture published");
      }
    };
    if (held >= 3000) clear();
    else setTimeout(clear, 3000 - held);
  }

  /* ---- gestures ------------------------------------------------------- */

  async handleInteract(u, res) {
    this.lastSeen = Date.now();
    const reply = (code, body) => {
      res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    const type = u.searchParams.get("type") || "tap";
    const pageIndex = parseInt(u.searchParams.get("page") || "0", 10);
    const x = parseFloat(u.searchParams.get("x") || "0");
    const y = parseFloat(u.searchParams.get("y") || "0");
    const id = u.searchParams.get("id") || null;

    try {
      await this.openPortal();
    } catch (e) {
      return reply(500, { ok: false, error: e.message });
    }
    if (type === "warm") return reply(200, { ok: true, session: "live" });

    /* the TV can be on a different page than the portal is showing */
    if (pageIndex !== this.portalPage) {
      await this.portal.gotoPage(pageIndex);
      this.portalPage = pageIndex;
    }

    this.log("interact:", type, "at", Math.round(x) + "," + Math.round(y), "page", pageIndex, id ? "id " + id : "");
    const swipe = type === "swipeup" || type === "swipedown";
    /* THE RULE (Dave): the portal is the ONLY source of
     * ready-to-snapshot information. The gesture path dispatches the
     * gesture and waits for the portal's own redraw announcement -
     * no quiet-timers, and no capture of its own: that announcement
     * flows through onPortalChange like every other signal and queues
     * THE capture (reason "interaction" via gestureInFlight). An
     * earlier version captured after a 900ms quiet heuristic, which
     * elapsed inside the calendar's silent loading window and baked
     * its blurred "Loading" spinner overlay into the published image. */
    const redraw = swipe ? this.portal.nextSignal(15000, (m) => m.source !== "page") : null;
    /* Each gesture gets a token. A previous gesture's wait can still be
     * pending when the next one starts (its waiter is resolved by the
     * redraw, but a timeout that outlives it fires anyway), and the
     * stale timeout used to clear THIS gesture's flags: seen live
     * 2026-08-28, swipe #1's 15s timeout landed 65ms into swipe #2,
     * cleared gestureInFlight, and swipe #2's redraw was then filed as
     * ordinary data - no "interaction" reason, no imageOnly, so the TV
     * held its one-swipe lock for the full cooldown and the spinner
     * lied about being finished. */
    const myGesture = (this.gestureSeq = (this.gestureSeq || 0) + 1);
    if (swipe) {
      this.setBusy(true, type);
      this.gestureInFlight = true;
    }
    let result;
    try {
      result = swipe
        ? await this.portal.swipe(type, x, y, id)
        : await this.portal.tap(x, y, id);
    } catch (e) {
      this.gestureInFlight = false;
      this.setBusy(false, "gesture failed");
      return reply(500, { ok: false, error: e.message });
    }
    if (!result.handled) {
      this.gestureInFlight = false;
      this.setBusy(false, "gesture ignored");
      return reply(200, result);
    }

    /* No socket interception, no payload waiting: the portal handles the
     * gesture itself and tells us when it has finished redrawing. A tap
     * needs no capture - the device already drew its own tick, and the
     * portal's own refresh will report anything else that changed. */
    if (swipe) {
      const done = await redraw;
      if (!done && this.gestureSeq === myGesture) {
        /* the portal never announced a redraw: nothing will capture, so
         * do not leave the TV spinning until the catch-up render. Only
         * when this is still the CURRENT gesture - a later one owns the
         * flags now. */
        this.gestureInFlight = false;
        this.setBusy(false, "no redraw signal");
      } else if (!done) {
        this.log("stale redraw timeout for a superseded gesture - ignored");
      }
      /* busy clears when the queued interaction capture publishes */
    }
    return reply(200, result);
  }

  async stop(why) {
    if (this.portalIdleSweep) clearInterval(this.portalIdleSweep);
    if (this.captureTimer) clearTimeout(this.captureTimer);
    if (this.appleWatchTimer) clearInterval(this.appleWatchTimer);
    if (this.portal) await this.portal.close(why).catch(() => {});
    this.portal = null;
    return super.stop(why);
  }
}

module.exports = { PaintedWorker, DEVICE_DRAWN };
