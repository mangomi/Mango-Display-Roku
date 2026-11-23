/*
 * The capture pipeline, shared by the one-shot renderer (render.js) and
 * the live interaction session (session.js).
 *
 * openHarness() loads the portal in designer mode inside a viewport-sized
 * iframe (the portal only signals readiness when embedded) and freezes
 * entrance animations. capturePage() then does the native-widget pass,
 * writes the image, films anything that has to be captured live, and
 * publishes the manifest.
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const nativeWidgets = require("./nativeWidgets");
const night = require("./night");

// Manifest contract version - see MANIFEST.md. Bump on a BREAKING change
// (a field removed or its meaning changed); additive fields do not need
// it. Clients should refuse a major version they do not understand rather
// than guess, which is the whole point of having it before there are two
// of them.
const SCHEMA_VERSION = 1;

/* The portal is an IFRAME in designer mode (the old pipeline) and the
 * PAGE ITSELF in painted mode, where it runs live at top level. Every
 * extractor needs whichever one is actually holding the portal. */
function portalFrameOf(page) {
  const embedded = page.frames().find((f) => f.url().includes("designer=true"));
  if (embedded) return embedded;
  const main = page.mainFrame();
  return main && main.url().includes("painted=true") ? main : null;
}

/* The portal re-applies its theme on EVERY layout push by swapping the
 * theme <link>; until the new sheet has loaded the page renders with
 * Bootstrap's defaults - white panels, white calendar cells - and the
 * readiness signal waits for widgets, not stylesheets. A still taken in
 * that window baked a white page that flipped back to the theme's black
 * on the next capture (external tester, 2026-09-02; the portal-side fix
 * is Mangomirror-Portal PR #71). Wait for the theme sheet(s) to report
 * loaded before the shutter, for up to 2s, and say what was found so the
 * next report can be checked in one log line. Never blocks a capture:
 * on timeout the still is taken as it is. */
async function waitForThemeStyles(frame) {
  const deadline = Date.now() + 2000;
  let state = null;
  for (;;) {
    state = await frame
      .evaluate(() => {
        const links = [...document.querySelectorAll('link[id^="theme-link"]')];
        const loaded = links.every((l) => {
          try {
            return !!l.sheet;
          } catch (e) {
            return true; /* cross-origin sheet: present, just unreadable */
          }
        });
        const main = document.getElementById("main");
        return {
          loaded,
          swapping: links.length > 1,
          hrefs: links.map((l) => (l.getAttribute("href") || "").split("/").pop().replace(/-bootstrap.*$/, "")),
          color: main ? getComputedStyle(main).backgroundColor : null,
        };
      })
      .catch(() => null);
    if (!state) return null;
    if ((state.loaded && !state.swapping) || Date.now() >= deadline) return state;
    await new Promise((r) => setTimeout(r, 100));
  }
}

// `groups` lives on the MainCtrl child scope, so walk the scope tree
// from $rootScope (works even with Angular debug info off)
async function extractPageMeta(page) {
  const portalFrame = portalFrameOf(page);
  if (!portalFrame) return null;
  try {
    return await portalFrame.evaluate(() => {
      if (!window.angular) return null;
      const roots = [document.querySelector("[ng-app]"), document.body, document.documentElement];
      for (const r of roots) {
        if (!r) continue;
        const inj = window.angular.element(r).injector();
        if (!inj) continue;
        let found = null;
        let gesture = null;
        const walk = (s) => {
          if (!s || found) return;
          if (s.gesture && !gesture) gesture = s.gesture;
          if (s.groups && s.groups.length) {
            found = s.groups;
            if (s.gesture) gesture = s.gesture;
            return;
          }
          walk(s.$$childHead);
          walk(s.$$nextSibling);
        };
        walk(inj.get("$rootScope"));
        if (found) {
          const on = (v) => v === true || v === 1 || v === "true" || v === "1";
          return {
            pageCount: found.length,
            pages: found.map((g) => ({
              delaySeconds: parseInt(g.delay, 10) || 60,
              transition: g.transition || "fade",
              autoRotate: g.isAutoPageRotation === true,
            })),
            // which remote gestures the user has switched on for this
            // display - the device honours these, same as the portal does
            gestures: {
              pageSwipe: on(gesture && gesture.touch_page_swipe),
              calendarScroll: on(gesture && gesture.touch_calendar_scroll),
            },
          };
        }
        break;
      }
      return null;
    });
  } catch (e) {
    console.error("page meta extraction failed:", e.message);
    return null;
  }
}

function wireDiagnostics(page) {
  page.on("pageerror", (e) => console.error("[pageerror]", e.message));
  page.on("requestfailed", (r) =>
    console.error("[requestfailed]", r.url().slice(0, 140), r.failure() && r.failure().errorText),
  );
  page.on("console", (m) => {
    if (m.type() === "error") console.error("[console]", m.text().slice(0, 200));
  });
  page.on("response", (r) => {
    if (r.status() >= 400) console.error("[http " + r.status() + "]", r.url().slice(0, 140));
  });
}

// ---- portal idle probe --------------------------------------------------
//
// The portal updates in TWO stages: a socket payload changes the model and
// Angular re-binds immediately, but the widget's real redraw is deferred.
// A calendar is the worst case - updateCalendarData schedules
// initializeCalendar 2000ms out, which schedules updatedCalendarView a
// further 400ms out - so for ~2.4s the page shows NEW header text around
// OLD contents. Every readiness test we had (text changed / DOM quiet)
// is satisfied inside that gap, so captures published stale widgets: a
// calendar event the user had just added was missing, and one they had
// deleted was still there.
//
// Rather than special-case the calendar's magic numbers, this tracks the
// WORK ITSELF. setTimeout is wrapped so we can see the deferred callbacks
// a payload schedules - and the ones those schedule in turn - and the
// capture waits until that whole cascade has drained and the DOM has
// stopped changing. Any widget with any deferral is covered, including
// ones nobody has written yet.
const IDLE_PROBE = `(() => {
  if (window.__mmIdle) return;
  // "The portal has finished" means every kind of work a redraw can wait
  // on, not just timers: a widget may redraw off a network response, an
  // animation frame, or an image finishing decode. Anything missing here
  // becomes a capture of a half-updated screen, which is the whole class
  // of bug this exists to end.
  const S = {
    pending: new Set(),   // timers + animation frames still to run
    net: 0,               // XHR/fetch in flight that we care about
    track: false,         // true while a payload is being applied
    activeUntil: 0,       // rolling window: extends while a cascade runs
    hardUntil: 0,         // ceiling so nothing can pin the page busy
    seen: 0,
    lastMutation: Date.now(),
  };
  const now = () => Date.now();
  // Work counts if it starts during the apply, or within a moment of
  // other tracked work finishing - that is what makes a CASCADE (a timer
  // that fetches, whose response schedules a redraw) hold the capture,
  // while an unrelated background poll started later does not.
  const wanted = () => (S.track || now() < S.activeUntil) && now() < S.hardUntil;
  const chain = () => { S.activeUntil = now() + 350; };

  const st = window.setTimeout.bind(window);
  const ct = window.clearTimeout.bind(window);
  window.setTimeout = function (fn, delay) {
    const d = Number(delay) || 0;
    if (typeof fn !== "function") return st.apply(null, arguments);
    const args = Array.prototype.slice.call(arguments, 2);
    let id;
    const wrapped = function () {
      S.pending.delete(id);
      try { return fn.apply(this, args); } finally { chain(); }
    };
    id = st(wrapped, d);
    if (d <= 8000 && wanted()) { S.pending.add(id); S.seen++; }
    return id;
  };
  window.clearTimeout = function (id) { S.pending.delete(id); return ct(id); };

  const raf = window.requestAnimationFrame && window.requestAnimationFrame.bind(window);
  if (raf) {
    window.requestAnimationFrame = function (fn) {
      let id;
      const wrapped = function (t) {
        S.pending.delete("raf" + id);
        try { return fn(t); } finally { chain(); }
      };
      id = raf(wrapped);
      if (wanted()) { S.pending.add("raf" + id); S.seen++; }
      return id;
    };
  }

  // A widget that redraws when its data arrives - rather than on a timer
  // - is invisible to timer tracking alone.
  const XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype && XHR.prototype.send) {
    const send = XHR.prototype.send;
    XHR.prototype.send = function () {
      if (wanted()) {
        S.net++; S.seen++;
        let done = false;
        const settle = () => { if (done) return; done = true; S.net--; chain(); };
        this.addEventListener("loadend", settle);
        // belt and braces: a request that never fires loadend must not
        // hold the capture open past the ceiling
        st(() => { if (!done) settle(); }, 8000);
      }
      return send.apply(this, arguments);
    };
  }
  if (window.fetch) {
    const f = window.fetch.bind(window);
    window.fetch = function () {
      if (!wanted()) return f.apply(null, arguments);
      S.net++; S.seen++;
      let done = false;
      const settle = () => { if (done) return; done = true; S.net--; chain(); };
      st(() => settle(), 8000);
      return f.apply(null, arguments).then(
        (r) => { settle(); return r; },
        (e) => { settle(); throw e; },
      );
    };
  }

  try {
    new MutationObserver(() => { S.lastMutation = now(); }).observe(document.documentElement, {
      subtree: true, childList: true, characterData: true, attributes: true,
    });
  } catch (e) {}
  window.__mmIdle = S;
})()`;

// Images are checked at wait time rather than tracked: a broken URL
// still resolves (the error event marks it complete), so this cannot
// hang on the portal's known 403 placeholders.
const IDLE_TEST = `(q => {
  const S = window.__mmIdle;
  if (!S) return true;
  if (S.pending.size || S.net > 0) return false;
  const imgs = document.images || [];
  for (let i = 0; i < imgs.length; i++) if (!imgs[i].complete) return false;
  return Date.now() - S.lastMutation >= q;
})`;

async function installIdleProbe(frame) {
  try {
    await frame.evaluate(IDLE_PROBE);
    return true;
  } catch (e) {
    return false;
  }
}

// Call immediately BEFORE applying a payload, so the deferred work it
// schedules is attributed to it.
async function markPortalWork(frame) {
  await installIdleProbe(frame);
  await frame
    .evaluate(() => {
      const S = window.__mmIdle;
      if (!S) return;
      S.pending.clear();
      S.seen = 0;
      S.track = true;
      // ceiling for follow-on work spawned by tracked callbacks
      S.hardUntil = Date.now() + 6000;
      S.lastMutation = Date.now();
    })
    .catch(() => {});
}

// Resolves when the cascade has drained AND the DOM has held still, so a
// screenshot taken after this shows what the user would see. Bounded: a
// page that never settles still publishes rather than hanging the update.
async function awaitPortalIdle(frame, opts) {
  const quiet = (opts && opts.quietMs) || 300;
  const cap = (opts && opts.capMs) || 8000;
  const t0 = Date.now();
  let timedOut = false;
  // Close the scheduling window HERE: everything the apply scheduled is
  // now counted, and timers started later (unrelated refresh cadences)
  // are not. Report what was actually tracked - "idle in 310ms" told us
  // nothing about whether the probe had seen the portal's work at all.
  const stats = await frame
    .evaluate(() => {
      const S = window.__mmIdle;
      if (!S) return null;
      S.track = false;
      // the ceiling starts from the moment we begin waiting
      S.hardUntil = Date.now() + 8000;
      return { pending: S.pending.size, net: S.net, seen: S.seen };
    })
    .catch(() => null);
  try {
    await frame.waitForFunction(IDLE_TEST, quiet, { timeout: cap, polling: 100 });
  } catch (e) {
    timedOut = true;
  }
  const waited = Date.now() - t0;
  console.log(
    "portal idle after " + waited + "ms" +
      (stats
        ? " (tracked " + stats.seen + " deferred, pending at wait start: " + stats.pending + " timers/frames + " + stats.net + " requests)"
        : " (PROBE MISSING)") +
      (timedOut ? " - CAPPED, page never settled" : ""),
  );
  return waited;
}

async function openHarness(page, opts) {
  const { url, width, height, outWidth, outHeight, stateDir } = opts;
  const th0 = Date.now();
  let thPrev = th0;
  const hm = [];
  const hmark = (l) => { const n = Date.now(); hm.push(l + "=" + (n - thPrev) + "ms"); thPrev = n; };
  await page.addInitScript(() => {
    window.__mmReady = false;
    window.addEventListener("message", (e) => {
      if (e && e.data && e.data.type === "mm-designer-ready") window.__mmReady = true;
    });
  });

  // the listener lives in an inline <script> so it exists before the
  // iframe starts loading (addInitScript does not fire for setContent)
  const scaleX = outWidth / width;
  const scaleY = outHeight / height;
  await page.setContent(
    '<!doctype html><html><body style="margin:0;background:#000;overflow:hidden">' +
      "<script>window.__mmReady=false;window.addEventListener('message',function(e){" +
      "if(e&&e.data&&e.data.type==='mm-designer-ready'){window.__mmReady=true;}});<\/script>" +
      '<iframe src="' + url.replace(/"/g, "&quot;") + '"' +
      ' style="display:block;border:0;width:' + width + "px;height:" + height + "px;" +
      "transform:scale(" + scaleX + "," + scaleY + ');transform-origin:0 0"></iframe>' +
      "</body></html>",
    { waitUntil: "load", timeout: 30000 },
  );

  // a screenshot robot does not need the portal's 3s entrance fade; the
  // handle is kept so live-capture handlers can restore animation later
  const state = { noAnimStyle: null };
  try {
    const iframeEl = await page.waitForSelector("iframe", { timeout: 10000 });
    const frame = await iframeEl.contentFrame();
    if (frame) {
      await frame.waitForLoadState("domcontentloaded");
      state.noAnimStyle = await frame.addStyleTag({
        content: "*,*::before,*::after{transition:none !important;animation:none !important;}",
      });
    }
  } catch (e) {
    console.error("no-anim CSS injection failed (fade will run):", e.message);
  }
  hmark("iframe+css");

  try {
    await page.waitForFunction("window.__mmReady === true", null, { timeout: 15000 });
    console.log("mm-designer-ready received");
  } catch (e) {
    console.error("no ready signal within 15s - capturing anyway");
  }
  hmark("portal-ready");
  await page.waitForTimeout(400);
  await applyCalendarOverride(page, stateDir);
  hmark("settle+override");
  console.log("harness: total=" + (Date.now() - th0) + "ms " + hm.join(" "));
  return state;
}

// A calendar the user scrolled with the remote is not part of what the
// portal serves on load - the backend hands the new range out over the
// socket and forgets it. The watcher keeps the last one it saw, so every
// render re-applies it and the view the user asked for survives the next
// refresh instead of snapping back a few seconds later.
async function applyCalendarOverride(page, stateDir) {
  let saved = null;
  try {
    // per-display state lives in the display's own directory; __dirname
    // is only right for the single-display development flow
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir || __dirname, "calendar-override.json"), "utf8"));
    if (raw && raw.widgets && Date.now() - raw.at < (raw.holdMs || 600000)) saved = raw.widgets;
  } catch (e) {
    return;
  }
  if (!saved || !Object.keys(saved).length) return;
  const frame = portalFrameOf(page);
  if (!frame) return;
  await markPortalWork(frame);
  try {
    const res = await frame.evaluate((data) => {
      // Only the page being rendered matters. Designer mode keeps every
      // page in the DOM, so an invisible calendar from another page would
      // otherwise be "updated" here and then waited on for a repaint that
      // never comes - six seconds added to every render of every page.
      const visible = [...document.querySelectorAll("[ng-swipe-up][ng-swipe-down]")].filter(
        (e) => getComputedStyle(e).visibility !== "hidden" && e.offsetParent !== null,
      );
      if (!visible.length) return { skip: "no calendar on this page" };

      // and only if it is not already showing what we would set
      const wanted = [];
      for (const el of visible) {
        let w = window.angular.element(el).scope();
        while (w && !w.widgetData) w = w.$parent;
        const id = w && w.widgetData ? String(w.widgetData.widgetSettingId) : null;
        const want = id && data[id];
        if (!want) continue;
        const now = w.widgetData.data && w.widgetData.data.initial_date;
        if (String(now) !== String(want.initial_date)) wanted.push({ el, id });
      }
      if (!wanted.length) return { skip: "already on the saved range" };

      let sc = window.angular.element(wanted[0].el).scope();
      while (sc && !sc.updateCalendarData) sc = sc.$parent;
      if (!sc) return { skip: "no handler" };
      // watch EVERY out-of-date targeted calendar: a page can hold
      // several, and watching only "the first visible calendar" meant
      // the wait stared at an untouched sibling, burned its full
      // timeout, and let the capture race the real widget's repaint
      window.__mmOverrideWatch = wanted.map((w) => ({
        el: w.el,
        before: (w.el.innerText || "").replace(/\s+/g, " ").slice(0, 60),
      }));
      sc.updateCalendarData(data); // runs its own $apply - never wrap it
      return { ids: wanted.map((w) => w.id) };
    }, saved);

    if (res.skip) return;
    // the portal defers its repaint behind a 2s timeout, so this is a
    // short wait for a change we know is coming, not a blind timeout
    // Wait for the portal to FINISH, not merely to start: the text-change
    // test this used to do is satisfied by the immediate $apply, ~2.4s
    // before the calendar redraws its contents.
    await awaitPortalIdle(frame, { quietMs: 300, capMs: 8000 });
    console.log("calendar: re-applied the scrolled range to widget(s)", res.ids.join(","));
  } catch (e) {
    console.error("calendar override failed:", e.message);
  }
}

/* Which displays get natively scrolled cells - "scroll" overlays: one
 * strip per cell, the device animates it - instead of filmed sprite
 * sheets. The client must understand the type first, so this is a prefix
 * list per platform: Roku's channel does (ScrollOverlay, 2026-09-02); tvOS
 * is queued in TVOS_PARITY_QUEUE.md and joins here once its app has it.
 * Anything not listed keeps receiving the sheets. */
const NATIVE_SCROLL_PREFIXES = ["RK", "ATV", "ET"]; /* ATV joined 2026-09-09: tvOS ff1a107; ET joined 2026-10-28: Echo Show overlay-scroll.js */
function wantsNativeScroll(deviceId) {
  const id = String(deviceId || "");
  return NATIVE_SCROLL_PREFIXES.some((p) => id.startsWith(p));
}

/* Same shape for the weather icons. An icon whose SVG animates only by
 * SMIL rotate / translate / opacity is shipped as a "motion" overlay -
 * one transparent PNG per moving part plus how it moves - and the device
 * animates it every refresh instead of stepping a filmed sheet (Dave,
 * 2026-09-02: "rather than trying to rotate it via GIF because it looks
 * very jerky"). Roku's channel has MotionOverlay; tvOS joins here once
 * its app has it. Icons the decomposer cannot handle keep the sheets. */
const NATIVE_WEATHER_PREFIXES = ["RK", "ATV", "ET"]; /* ATV joined 2026-09-09: tvOS d02eb65; ET joined 2026-10-28: Echo Show overlay-motion.js */
function wantsNativeWeather(deviceId) {
  const id = String(deviceId || "");
  return NATIVE_WEATHER_PREFIXES.some((p) => id.startsWith(p));
}

/* The idle-repaint guard (nativeWidgets.idleRepaintCss) hides the
 * animated weather icons while nothing is being captured. Lift it for
 * the whole of a capture - still, films and follow-ups included - and
 * put it back whatever happens. */
async function setIdle(page, idle) {
  const toggle = (on) => document.documentElement.classList.toggle("mm-idle", on);
  const f = portalFrameOf(page);
  if (f) await f.evaluate(toggle, idle).catch(() => {});
  await page.evaluate(toggle, idle).catch(() => {});
}

async function capturePage(page, opts) {
  await setIdle(page, false);
  try {
    return await capturePageInner(page, opts);
  } finally {
    await setIdle(page, true);
  }
}

async function capturePageInner(page, opts) {
  const { out, url, width, height, outWidth, outHeight, apiBase } = opts;
  // stage timings: "make it fast" needs measurements, not guesses
  const t0 = Date.now();
  let tPrev = t0;
  const marks = [];
  const mark = (label) => {
    const now = Date.now();
    marks.push(label + "=" + (now - tPrev) + "ms");
    tPrev = now;
  };
  const state = opts.state || { noAnimStyle: null };
  const outDir = path.dirname(path.resolve(out));

  // The portal keeps every page in the DOM (hidden pages use
  // visibility:hidden), so extractors see all pages' widgets - keep only
  // the rendered page's. Painted mode steps pages inside one URL, so the
  // caller says which page this is; the page= param is the old designer
  // pipeline, whose URL carries it. Defaulting to 0 with neither would
  // stamp EVERY page's manifest with page 0's overlays.
  const pageIdxMatch = url.match(/[?&]page=(\d+)/);
  const pageIdx =
    typeof opts.pageIndex === "number"
      ? opts.pageIndex
      : pageIdxMatch
        ? parseInt(pageIdxMatch[1], 10)
        : 0;
  const groups = [];
  const portalFrame = portalFrameOf(page);

  // Defensive sweep: a layered capture that DIED between injecting its
  // transparency styles and removing them would leave the live portal
  // poisoned for every later capture. Removing by tag at every start
  // costs nothing and makes the leak impossible.
  if (portalFrame) {
    await portalFrame
      .evaluate(() => {
        document.querySelectorAll("style[data-mm-layered]").forEach((t) => t.remove());
      })
      .catch(() => {});
  }
  await page
    .evaluate(() => {
      document.querySelectorAll("style[data-mm-layered]").forEach((t) => t.remove());
    })
    .catch(() => {});

  // Ask the portal whether this is a good moment to screenshot. Painted
  // mode owns the answer (mmScreenshot.settled(): nothing queued,
  // nothing loading) - the portal knows its own internals; this side
  // only asks. Matters for captures no ready signal precedes (page
  // steps, catch-up renders). Capped so a stuck load cannot stall
  // captures; absent mmScreenshot (the old designer pipeline) it is an
  // immediate no-op.
  if (portalFrame) {
    await portalFrame
      .waitForFunction(
        () => !window.mmScreenshot || !window.mmScreenshot.settled || window.mmScreenshot.settled(),
        null,
        { timeout: 4000 },
      )
      .catch(() => {});
  }
  mark("portal-settled");

  /* Night mode: the portal covers everything with a black video and a
   * badge; nothing underneath may be extracted or drawn (see night.js) */
  /* settle first: the cover lags the setting by a beat either way, and a
   * capture inside that beat bakes the black cover into a day page (or
   * misses it on a night page) - see night.settleNightCover */
  if (portalFrame && (await night.settleNightCover(portalFrame, 6000))) {
    const pageMeta = await extractPageMeta(page);
    const n = await night.captureNight(page, portalFrame, {
      out,
      outDir,
      width,
      height,
      outWidth,
      outHeight,
      outScale: outWidth / width,
    });
    mark("night");
    const manifest = {
      schema: SCHEMA_VERSION,
      canvas: { width, height },
      rotation: opts.rotation || 0,
      night: true,
      overlays: n.overlays,
      effects: [],
      targets: [],
      regions: [],
      pageMeta,
      imageFile: path.basename(n.outPath),
      imageHash: crypto.createHash("md5").update(fs.readFileSync(n.outPath)).digest("hex").slice(0, 12),
    };
    fs.writeFileSync(out.replace(/\.jpe?g$/i, "") + ".manifest.json", JSON.stringify(manifest, null, 1));
    console.log("timings: total=" + (Date.now() - t0) + "ms " + marks.join(" ") + " (night mode)");
    console.log("manifest: night mode, " + n.overlays.length + " overlay(s)" + (pageMeta ? ", " + pageMeta.pageCount + " page(s)" : ""));
    return manifest;
  }

  /* set by any handler that skipped filming so the page could publish
   * now; the caller re-captures with filming allowed straight after */
  const filmState = { pending: false };
  const handlerCtx = {
    outDir,
    outScale: outWidth / width,
    canvasW: width,
    canvasH: height,
    deferFilming: opts.deferFilming === true,
    filmState,
    nativeScroll: wantsNativeScroll(opts.deviceId),
    nativeWeather: wantsNativeWeather(opts.deviceId),
    /* the page being captured, and the network's view of an image URL
     * (livePortal.imageLoad): the slideshow handler needs both to prove
     * a single photo is in the still before leaving it there */
    pageIdx,
    imageLoad: typeof opts.imageLoad === "function" ? opts.imageLoad : null,
  };
  if (portalFrame) {
    for (const handler of nativeWidgets.handlers) {
      try {
        let found = await handler.extract(portalFrame, handlerCtx);
        found = found.filter((o) => o.page === undefined || o.page === pageIdx);
        if (found.length && handler.process) {
          // process may drop entries (e.g. non-animated GIFs) - only
          // survivors get hidden, so nothing leaves a blank hole
          found = await handler.process(found, handlerCtx);
        }
        if (found.length) {
          await handler.hide(portalFrame, found, handlerCtx);
          groups.push({ handler, items: found });
        }
      } catch (e) {
        console.error("native-widget handler '" + handler.type + "' failed:", e.message);
      }
    }
    if (groups.length) await page.waitForTimeout(100);
  }
  mark("widgets");

  // display-wide visual overlays are animated natively on the Roku
  let effects = [];
  if (portalFrame) {
    try {
      effects = await nativeWidgets.extractEffects(portalFrame, { outDir, canvasW: width, canvasH: height });
      await nativeWidgets.hideEffects(portalFrame);
      if (effects.length) {
        await page.waitForTimeout(80);
        console.log("effects:", effects.map((e) => e.type).join(", "));
      }
    } catch (e) {
      console.error("effect extraction failed:", e.message);
    }
  }
  mark("effects");

  // interactive targets (task checkboxes) - drawn natively so a remote
  // press can tick instantly
  let targets = null;
  if (portalFrame) {
    try {
      targets = await nativeWidgets.extractTargets(portalFrame, { outDir, apiBase, pageIdx });
      if (targets) {
        await nativeWidgets.hideTargets(portalFrame, targets.items);
        await page.waitForTimeout(60);
        console.log("targets:", targets.items.length);
      }
    } catch (e) {
      console.error("target extraction failed:", e.message);
    }
  }
  mark("targets");

  // layered mode: a rotating background or a video widget needs the
  // widgets captured as a transparent PNG
  /* Transparency is per PAGE, not per mode: only a page whose background
   * the device draws underneath may be captured with alpha. Forcing it
   * for every painted page cost every OTHER page its background - they
   * published transparent with nothing behind them and went black on the
   * TV. */
  if (portalFrame) {
    const theme = await waitForThemeStyles(portalFrame);
    if (theme) {
      console.log(
        "still: theme " + (theme.hrefs.join("+") || "none") +
          (theme.loaded ? "" : " NOT LOADED") + (theme.swapping ? " (mid-swap)" : "") +
          ", page " + theme.color,
      );
    }
  }
  const layered = groups.some((g) => g.handler.type === "background" && g.items.length);
  let outPath = out;
  if (layered && portalFrame) {
    /* tagged so they can be found and REMOVED: the live portal is one
     * persistent page, so anything injected here outlives this capture.
     * Leaving these in made the NEXT page screenshot transparent, and
     * the JPEG encoder flattens transparency onto white - a layered
     * page 1 turned every later page's background white (Dave's page 2,
     * 2026-08-24) where the portal's own page color belongs. */
    const inject = (css) => {
      const tag = document.createElement("style");
      tag.setAttribute("data-mm-layered", "1");
      tag.textContent = css;
      document.head.appendChild(tag);
    };
    await portalFrame.evaluate(
      inject,
      "html,body{background:transparent !important;}" +
        "#main{background:transparent !important;}" +
        "#pageTransition,#pageTransition>div{background-color:transparent !important;}",
    );
    await page.evaluate(inject, "html,body{background:transparent !important;}");
    await page.waitForTimeout(120);
    outPath = out.replace(/\.jpe?g$/i, "") + ".png";
  }

  /* Re-assert the hides immediately before the shutter. Between the
   * handler pass and here the page has had a settle timeout, an effects
   * pass and a targets pass to run digests in, and Angular re-rendering a
   * widget hands back fresh DOM carrying none of the inline styles we
   * set - which baked scrolling calendar cells into the very screenshot
   * their sprite is meant to replace (Dave, 2026-09-02). Cheap: one
   * evaluate per handler that hides anything. */
  if (portalFrame && groups.length) {
    for (const g of groups) {
      if (!g.handler.hide || !g.items.length) continue;
      try {
        await g.handler.hide(portalFrame, g.items, handlerCtx);
      } catch (e) {
        console.error("re-hide '" + g.handler.type + "' failed:", e.message);
      }
    }
  }

  if (layered) {
    await page.screenshot({ path: outPath, type: "png", omitBackground: true });
  } else {
    await page.screenshot({ path: outPath, type: "jpeg", quality: 85 });
  }
  if (layered) {
    const removeLayered = () => {
      document.querySelectorAll("style[data-mm-layered]").forEach((t) => t.remove());
    };
    if (portalFrame) await portalFrame.evaluate(removeLayered).catch(() => {});
    await page.evaluate(removeLayered).catch(() => {});
  }
  mark("screenshot");

  const captureCtx = {
    outDir,
    layered,
    outScale: outWidth / width,
    canvasW: width,
    canvasH: height,
    nativeScroll: wantsNativeScroll(opts.deviceId),
    nativeWeather: wantsNativeWeather(opts.deviceId),
    /* Filming sprite sheets for a NEW cell geometry costs tens of
     * seconds (436 frames when a calendar switched to Monthly view,
     * 2026-09-01) and the user waits on a spinner for all of it. When
     * this is set, handlers publish what is already cached and set
     * filmPending instead; the caller re-captures straight after, and
     * the animations arrive a few seconds behind the page. */
    deferFilming: opts.deferFilming === true,
    filmPending: false,
    reenableAnimations: async () => {
      /* painted mode: the portal froze its own animations, so filming the
       * weather icons means lifting THAT style, not ours */
      if (portalFrame) {
        await portalFrame
          .evaluate(() => {
            const tag = document.querySelector("style[data-mm-painted]");
            if (tag) {
              window.__mmPaintedFreeze = tag;
              tag.remove();
            }
          })
          .catch(() => {});
      }
      if (state.noAnimStyle) {
        await state.noAnimStyle.evaluate((n) => n.remove()).catch(() => {});
        state.noAnimStyle = null;
        await page.waitForTimeout(250);
      }
    },
  };
  for (const g of groups) {
    if (!g.handler.captureAfter) continue;
    try {
      g.items = await g.handler.captureAfter(page, portalFrame, g.items, captureCtx);
      /* an item may expand into several overlays that must keep its
       * place in paint order (a weather icon's frame sheet between its
       * motion layers) */
      g.items = g.items.flatMap((o) => {
        const extras = o._extras || [];
        delete o._extras;
        return [o, ...extras];
      });
    } catch (e) {
      console.error("live capture '" + g.handler.type + "' failed:", e.message);
    }
    mark("film:" + g.handler.type);
  }

  // Filming strips every background so the frames carry icon pixels only.
  // Those styles must not outlive the burst: the page is reused for later
  // captures, and a leftover strip turns the next still into text on
  // black with no panels at all.
  const unfilm = (target) =>
    target
      .evaluate(() => {
        document.querySelectorAll("style").forEach((n) => {
          if ((n.textContent || "").includes("mm-film")) n.remove();
        });
      })
      .catch(() => {});
  await unfilm(page);
  if (portalFrame) await unfilm(portalFrame);

  // areas where a pointer gesture is live (calendar swipe surfaces)
  let regions = null;
  try {
    regions = await nativeWidgets.extractRegions(portalFrame, { pageIdx });
    if (regions) console.log("regions:", regions.length);
  } catch (e) {
    console.error("region extraction failed:", e.message);
  }
  mark("regions");

  const pageMeta = await extractPageMeta(page);
  const overlays = groups.flatMap((g) => g.items);
  const manifest = {
    schema: SCHEMA_VERSION,
    canvas: { width, height },
    rotation: opts.rotation || 0,
    overlays,
    effects,
    targets,
    regions,
    pageMeta,
    imageFile: path.basename(outPath),
    // Content identity for the image, so a device only re-fetches and
    // re-decodes a page whose pixels actually changed. Filenames are
    // stable across renders; without this every publish looked new.
    imageHash: crypto.createHash("md5").update(fs.readFileSync(outPath)).digest("hex").slice(0, 12),
  };
  fs.writeFileSync(out.replace(/\.jpe?g$/i, "") + ".manifest.json", JSON.stringify(manifest, null, 1));
  mark("manifest");
  console.log("timings: total=" + (Date.now() - t0) + "ms " + marks.join(" "));
  console.log(
    "manifest:",
    overlays.length,
    "overlay(s)" + (pageMeta ? ", " + pageMeta.pageCount + " page(s)" : ""),
  );
  console.log(
    "saved",
    outPath,
    outWidth + "x" + outHeight + " (canvas " + width + "x" + height + ")" + (layered ? " [layered]" : ""),
  );
  /* set after the file is written, so it never lands on disk: a signal
   * to the caller that sheets still need filming for this page */
  if (captureCtx.filmPending || filmState.pending) manifest.filmPending = true;
  return manifest;
}

module.exports = {
  openHarness,
  capturePage,
  portalFrameOf,
  extractPageMeta,
  wireDiagnostics,
  installIdleProbe,
  markPortalWork,
  awaitPortalIdle,
};
