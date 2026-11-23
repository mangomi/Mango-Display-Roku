/*
 * A live portal, per display.
 *
 * The portal runs here exactly as it runs on an Android TV: its own
 * socket, its own timers, its own reloads. We do not push data into it,
 * we do not replay its update handlers, and we do not guess when it has
 * finished drawing - it tells us (?painted=true, see the portal repo's
 * js/service/paintedMode.js). Our whole job is: listen, screenshot,
 * publish.
 *
 * This replaces the designer-mode pipeline, where the portal was inert
 * (preview mode opens no socket) and the service had to impersonate a
 * display: hold the socket, intercept the backend's replies, push
 * payloads through the portal's own updaters, and infer from outside when
 * a repaint had landed. Every one of those inferences eventually shipped
 * a stale screenshot.
 *
 * Two things this owns that the portal deliberately does not:
 *
 *  - BLOCKING MEDIA the device paints itself. Page backgrounds, slideshow
 *    photos and visual-overlay sprites are drawn natively on the TV from
 *    URLs in the manifest, so downloading them here is pure waste:
 *    measured 2400KB -> 37KB per page. This belongs to whoever owns the
 *    browser, because in-page interception leaks (a media prefetcher
 *    using fetch/XHR, stylesheet rules, and parser-created elements all
 *    bypass any property hook).
 *
 *  - RESOLUTION. The page is laid out at the display's canvas - normally
 *    the device's own resolution (2026-09-02), so the screenshot is 1:1
 *    with what the TV shows, text is rasterised on whole pixels, and the
 *    backend (which the portal tells its window size) scales the layout
 *    to it like it does for any browser display. The device scale factor
 *    outW/canvasW is therefore 1; the expression stays only so a canvas
 *    that ever differs from the output still comes out at the TV's size.
 */
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");

/* Media the device draws itself. Weather icons are deliberately absent:
 * they are kilobytes, their intrinsic size drives layout, and the capture
 * pipeline films them from this page to build its sprite sheets. */
const BLOCKED_MEDIA = /\/visualoverlays\/|myimages\.mangodisplay\.com|\/backgrounds\//;

/* RETIRED 2026-09-02: Mangomirror-Portal PR #68 is merged and deployed,
 * and nothing ships with either directory below any more. The two
 * mechanisms stay as env-gated emergency levers - set PORTAL_PREVIEW_DIR
 * to stand in for a portal with no painted mode at all (a checkout of a
 * branch's WebContent), or PORTAL_PATCH_DIR to serve one in-flight file
 * over a deployed portal. Unset, both are inert. Remember that a pinned
 * file MASKS the deployed one for as long as the pin is in place. */
const PREVIEW_DIR = process.env.PORTAL_PREVIEW_DIR || "";
const PREVIEW_FILES = [
  { match: /\/js\/service\/paintedMode\.js/, file: "js/service/paintedMode.js" },
  { match: /\/js\/controller\/mainController\.js/, file: "js/controller/mainController.js" },
];

/* A narrower cousin of PREVIEW_DIR. That one stands in for a portal with
 * no painted mode at all and replaces a fixed set of files. This one
 * serves whatever happens to be in a directory, matched by its path
 * under the portal root - for trying ONE in-flight portal change against
 * a deployed portal that is otherwise current. Injecting the full shim
 * for that would drag along stale copies of everything else. */
const PATCH_DIR = process.env.PORTAL_PATCH_DIR || "";

function patchFiles(dir, base) {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = (base ? base + "/" : "") + entry.name;
    if (entry.isDirectory()) out.push(...patchFiles(full, rel));
    else if (entry.isFile()) out.push({ rel, full });
  }
  return out;
}

let reniceWarned = false;
function reniceChromium(log) {
  if (process.platform !== "linux") return 0;
  const os = require("os");
  let entries;
  try {
    entries = fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d));
  } catch (e) {
    return 0;
  }
  const kids = new Map();
  const comm = new Map();
  for (const pid of entries) {
    try {
      const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
      const close = stat.lastIndexOf(")");
      const name = stat.slice(stat.indexOf("(") + 1, close);
      const ppid = stat.slice(close + 2).split(" ")[1];
      comm.set(pid, name);
      if (!kids.has(ppid)) kids.set(ppid, []);
      kids.get(ppid).push(pid);
    } catch (e) {}
  }
  let n = 0;
  const stack = [String(process.pid)];
  while (stack.length) {
    const p = stack.pop();
    for (const k of kids.get(p) || []) {
      stack.push(k);
      if (/chrom/i.test(comm.get(k) || "")) {
        try {
          if (os.getPriority(parseInt(k, 10)) < 10) {
            os.setPriority(parseInt(k, 10), 10);
            n++;
          }
        } catch (e) {
          if (!reniceWarned) {
            reniceWarned = true;
            log && log("could not renice chromium: " + e.message);
          }
        }
      }
    }
  }
  return n;
}

class LivePortal {
  /*
   * opts: { portalBase, major, minor, deviceId, outW, outH,
   *         canvasW, canvasH, onChange(message), log(...) }
   */
  constructor(opts) {
    this.opts = opts;
    this.log = opts.log || console.log;
    this.browser = null;
    this.page = null;
    this.ready = false;
    this.lastSeq = 0;
    this.waiters = [];
  }

  url() {
    return (
      this.opts.portalBase +
      "?major=" + this.opts.major +
      "&minor=" + this.opts.minor +
      "&macaddress=" + this.opts.deviceId +
      "&painted=true" +
      /* embed=true is the portal's own "render the landscape page directly,
       * never the rotation host" switch (parentController.js) - the same
       * flag its rotated iframe passes. A rotated display is rendered
       * unrotated at a portrait canvas; the device turns it. */
      (this.opts.embed ? "&embed=true" : "") +
      /* designer=true: no socket, no TV takeover - the portal's own
       * preview protections. Synthetic displays only (see simWorker.js):
       * hundreds of copies of one layout can then coexist. */
      (this.opts.designer ? "&designer=true&page=0" : "")
    );
  }

  async open() {
    if (this.page && !this.page.isClosed()) return "reused";
    if (PREVIEW_DIR && !fs.existsSync(path.join(PREVIEW_DIR, PREVIEW_FILES[0].file))) {
      throw new Error("PORTAL_PREVIEW_DIR is set but has no painted-mode files: " + PREVIEW_DIR);
    }

    this.browser = await chromium.launch({
      args: [
        /* a live portal must keep running while it is not the foreground
         * tab, or its timers throttle and updates silently stop */
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
      ],
    });

    const canvasW = this.opts.canvasW || 1920;
    const canvasH = this.opts.canvasH || 1080;
    const pageOpts = {
      viewport: { width: canvasW, height: canvasH },
      /* renders at canvas size, outputs at the TV's resolution */
      deviceScaleFactor: (this.opts.outW || canvasW) / canvasW,
      hasTouch: true,
    };
    /* The page runs in the DISPLAY's timezone, not the container's. The
     * portal's whole notion of "now" - the day-rollover timer, the
     * calendar's today highlight, every moment()/new Date() - follows
     * the browser clock, which on a real TV sits in the user's home. A
     * UTC container flipped everyone's "today" at UTC midnight (8pm US
     * Eastern). The zone comes from the display's own settings; see
     * paintedWorker.openPortal for how it is learned and corrected. */
    if (this.opts.timezoneId) pageOpts.timezoneId = this.opts.timezoneId;
    try {
      this.page = await this.browser.newPage(pageOpts);
    } catch (e) {
      if (!pageOpts.timezoneId) throw e;
      this.log("timezone '" + pageOpts.timezoneId + "' rejected (" + e.message + ") - opening without it");
      delete pageOpts.timezoneId;
      this.page = await this.browser.newPage(pageOpts);
    }

    /* The fleet process must stay responsive while the task's CPU is
     * all browsers (health checks, polls). Raising its own priority
     * needs a capability Fargate does not grant, but LOWERING the
     * browsers' is always allowed. Playwright hides the browser's pid,
     * so walk our own descendants in /proc (Linux only; a no-op
     * elsewhere) and nice every Chromium we find - renderers included,
     * since the page exists by now. */
    reniceChromium(this.log);

    await this.installRoutes();
    await this.installPatches();
    await this.installSignalBridge();
    await this.installEffectHide();

    this.page.on("pageerror", (e) => this.log("[portal error]", e.message));
    /* the portal's own complaints are the only visibility into failures
     * that never produce a signal (an API 500, an exception inside a
     * success callback) - errors and warnings only, so the log stays
     * quiet in health */
    this.console = [];
    this.page.on("console", (m) => {
      const kind = m.type();
      /* a short tail of everything, for the post-mortem of an open that
       * never signalled ready */
      this.console.push(kind + ": " + m.text().slice(0, 200));
      if (this.console.length > 40) this.console.shift();
      if (kind === "error" || kind === "warning") {
        this.log("[portal " + kind + "]", m.text().slice(0, 300));
      }
    });
    this.page.on("close", () => {
      this.ready = false;
    });

    /* The portal announces "reload" exactly once per boot, and only
     * after every deferred widget on the shown page has reported drawn
     * (paintedMode holds the announcement until then - completion
     * tracking, not timing). That one signal IS boot-complete; there is
     * no burst to wait out. */
    const first = this.nextSignal(60000, (m) => m.source === "reload");
    await this.page.goto(this.url(), { waitUntil: "domcontentloaded", timeout: 60000 });
    const hello = await first;
    if (!hello) throw new Error("portal never signalled ready - is painted mode present?");
    this.ready = true;
    this.log("live portal ready (" + hello.source + ", " + (await this.pageCount()) + " page(s))");
    return "opened";
  }

  async installRoutes() {
    /* Photos the DEVICE draws - slideshow and image widgets, rotating
     * backgrounds - must not be downloaded by this browser at all. The
     * host block below only knows our own image host; a household's
     * Google Photos albums (lh3.googleusercontent.com, 655 photos across
     * four slideshows on one page, 2026-09-11) sailed past it, the
     * portal preloaded every one, and that display's Chromium grew from
     * 250 MB to ~4.5 GB and crashed its renderer every half hour. So the
     * decision is by DATA, not host: any image URL in a slideshow/image
     * widget's photo list, or in a rotating background's queue, is
     * answered 204 like the blocked hosts are. Calendar photos keep the
     * exemption the host block has.
     *
     * The page PUSHES the URL set to Node so the route decides
     * synchronously (a route that awaited page.evaluate during the
     * initial navigation deadlocked goto). The collector is deliberately
     * cheap: MainCtrl's scope is looked up directly (no scope-tree walk),
     * inline styles are read (no getComputedStyle, which forces a style
     * recalc), and it runs every 500 ms only until the set is populated
     * or 30 s have passed, then every 5 s. The first version of this
     * walked every scope and forced style every 2 s in every portal and
     * roughly tripled the fleet's idle CPU (production, 2026-09-11).
     * Calendar-photo exemption: checked in Node, only for a URL that IS
     * in the set, and only once the portal is ready. Registered BEFORE
     * the host route so that route still wins for its own hosts. */
    this.devicePhotos = new Set();
    this.calendarPhotos = new Set();
    this.blockedPhotos = 0;
    /* What the NETWORK says about each image URL: is a request for it
     * still in flight, and did the last one that finished bring pixels?
     * The capture asks this before it trusts a photo the portal painted
     * into the still (nativeWidgets: slideshow handler) - the portal
     * reports "loaded" from a probe image, and this is the independent
     * check that the page's own request for the same URL is not still on
     * its way. Keyed by the URL first asked for, so a redirect chain is
     * one load. A blocked photo is answered 204 and never counts. */
    this.imageLoads = new Map();
    const loadOf = (req, create) => {
      try {
        if (req.resourceType() !== "image") return null;
        let root = req;
        for (let hop = root.redirectedFrom(); hop; hop = root.redirectedFrom()) root = hop;
        const url = root.url();
        if (!/^https?:/i.test(url)) return null;
        let entry = this.imageLoads.get(url);
        if (!entry && create) {
          if (this.imageLoads.size >= 2000) this.imageLoads.delete(this.imageLoads.keys().next().value);
          entry = { inflight: 0, ok: false };
          this.imageLoads.set(url, entry);
        }
        return entry || null;
      } catch (e) {
        return null;
      }
    };
    this.page.on("request", (req) => {
      if (req.redirectedFrom()) return; /* a later hop of a load already counted */
      const entry = loadOf(req, true);
      if (entry) entry.inflight++;
    });
    this.page.on("requestfinished", async (req) => {
      const entry = loadOf(req, false);
      if (!entry) return;
      let status = 0;
      try {
        const res = await req.response();
        status = res ? res.status() : 0;
      } catch (e) {}
      if (status >= 300 && status < 400) return; /* the next hop finishes this load */
      entry.ok = status >= 200 && status < 300 && status !== 204;
      entry.inflight = Math.max(0, entry.inflight - 1);
    });
    this.page.on("requestfailed", (req) => {
      const entry = loadOf(req, false);
      if (!entry) return;
      entry.ok = false;
      entry.inflight = Math.max(0, entry.inflight - 1);
    });
    /* portalPaintsPhoto asks the PAGE, from inside a route. While the
     * document is still being parsed that can deadlock the navigation
     * (the parser waits for the request the route is holding), and no
     * widget photo is asked for that early anyway - so it only asks a
     * document that has finished parsing. */
    this.domParsed = false;
    this.page.on("framenavigated", (frame) => {
      if (frame === this.page.mainFrame()) this.domParsed = false;
    });
    this.page.on("domcontentloaded", () => {
      this.domParsed = true;
    });
    await this.page.exposeFunction("__mmPhotoSets", (drawn) => {
      this.devicePhotos = new Set(drawn || []);
    });
    await this.page.addInitScript(() => {
      const abs = (v) => {
        try {
          return new URL(v, location.href).href;
        } catch (e) {
          return v || "";
        }
      };
      let lastKey = "";
      const collect = () => {
        if (!window.angular) return false;
        const ctl = document.querySelector('[ng-controller="MainCtrl"]');
        const sc = ctl ? window.angular.element(ctl).scope() : null;
        if (!sc) return false;
        const drawn = new Set();
        try {
          (sc.imageWidgetList || []).forEach((d) => {
            const ws = d && d.widgetSetting;
            if (ws && ws.contentType === "pdf") return;
            /* a widget holding ONE photo is painted by the portal into
             * the still (portal: mmPaintedSinglePhoto) - its photo must
             * load here. A portal without the function has no such
             * widgets, and everything stays device-drawn. */
            try {
              if (typeof sc.mmPaintedSinglePhoto === "function" && sc.mmPaintedSinglePhoto(d) === true) return;
            } catch (e) {}
            (d && d.images ? d.images : []).forEach((i) => {
              const v = typeof i === "string" ? i : i && (i.url || i.src || i.imageUrl);
              if (v) drawn.add(abs(v));
            });
          });
          /* every page background is device-drawn, one photo or many
           * (2026-09-21), so none of its photos may load here */
          (sc.allPhotos || []).forEach((ph) => ph && ph.regular && drawn.add(abs(ph.regular)));
          for (const id of ["bg_img_1", "bg_img_2"]) {
            const el = document.getElementById(id);
            const m = el && (el.style.background || el.style.backgroundImage || "").match(/url\(["']?([^"')]+)["']?\)/);
            if (m && m[1]) drawn.add(abs(m[1]));
          }
        } catch (e) {}
        const key = drawn.size + ":" + [...drawn].slice(0, 3).join("|");
        if (key !== lastKey) {
          lastKey = key;
          try {
            window.__mmPhotoSets([...drawn]);
          } catch (e) {}
        }
        return drawn.size > 0;
      };
      const t0 = Date.now();
      const tick = () => {
        const populated = collect();
        setTimeout(tick, populated || Date.now() - t0 > 30000 ? 5000 : 500);
      };
      setTimeout(tick, 0);
    });
    const portalOrigin = (() => {
      try {
        return new URL(this.opts.portalBase).origin;
      } catch (e) {
        return "";
      }
    })();
    /* the predicate receives a URL object, not a string */
    await this.page.route((u) => !portalOrigin || !String(u.href || u).startsWith(portalOrigin), async (route) => {
      const req = route.request();
      if (req.resourceType() !== "image") return route.continue();
      const url = req.url();
      if (!this.devicePhotos.has(url)) return route.continue();
      if (this.calendarPhotos.has(url)) return route.continue();
      /* The set is up to five seconds old. A widget that has just become
       * a single photo is the portal's to paint, whatever the set still
       * says - ask the page (the layer carries the URL before the
       * request leaves). Not remembered: the widget can become a
       * slideshow again. */
      if (await this.portalPaintsPhoto(url)) return route.continue();
      /* the rare case: the same photo also sits on a calendar day, where it
       * is baked into the still. Ask the page - only for set members, and
       * only once the portal is up (never during the initial navigation) */
      if (this.ready) {
        let onCalendar = false;
        try {
          onCalendar = await this.page.evaluate((u) => {
            const abs = (v) => {
              try {
                return new URL(v, location.href).href;
              } catch (e) {
                return v || "";
              }
            };
            for (const root of document.querySelectorAll('[id^="calendar_"]')) {
              for (const img of root.querySelectorAll("img")) {
                if (abs(img.currentSrc || img.getAttribute("src")) === u) return true;
              }
            }
            try {
              const ctl = document.querySelector('[ng-controller="MainCtrl"]');
              const sc = ctl && window.angular ? window.angular.element(ctl).scope() : null;
              const pages = [].concat(sc && sc.groups ? sc.groups : [], sc && sc.temppgroups ? sc.temppgroups : []);
              for (const g of pages) {
                for (const w of (g && g.widgets) || []) {
                  if (!/calendar/i.test(String(w && w.contentType))) continue;
                  const ev = w.data && w.data.events;
                  const evs = Array.isArray(ev) ? ev : ev && Array.isArray(ev.data) ? ev.data : [];
                  for (const e of evs) if (e && e.imageUrl && abs(e.imageUrl) === u) return true;
                }
              }
            } catch (e) {}
            return false;
          }, url);
        } catch (e) {
          onCalendar = false;
        }
        if (onCalendar) {
          this.calendarPhotos.add(url);
          return route.continue();
        }
      }
      this.blockedPhotos++;
      if (this.blockedPhotos === 1 || this.blockedPhotos % 100 === 0) {
        this.log("device-drawn photos blocked: " + this.blockedPhotos + " (latest " + url.slice(0, 80) + ")");
      }
      return route.fulfill({ status: 204, body: "" });
    });

    await this.page.route(BLOCKED_MEDIA, async (route) => {
      /* Calendar photos live on the blocked host too: the photo-calendar
       * feature puts a user's picture on a day (an <img> in the event, or
       * the day cell's inline background), and refusing it baked the
       * portal's "no access to image" placeholder into every such cell
       * (tester, 2026-09-02). The distinction is not the link - the image
       * widget can carry the very same My Files link - but WHERE the
       * element lives. So ask the page: is this URL referenced from
       * inside a calendar widget right now (or was it, before a rebuild)?
       * Only then does it load and get baked, which is what a static
       * picture in a cell should do. Everything else on the host keeps
       * the block: slideshows and backgrounds are drawn by the device. */
      const url = route.request().url();
      /* One photo in an image widget is painted by the portal into the
       * still, wherever it is hosted (My Files lives on this host) */
      if (route.request().resourceType() === "image" && (await this.portalPaintsPhoto(url))) {
        return route.continue();
      }
      if (/myimages\.mangodisplay\.com/.test(url)) {
        let inCalendar = false;
        try {
          inCalendar = await this.page.evaluate((u) => {
            const seen = (window.__mmCalendarImg = window.__mmCalendarImg || new Set());
            if (seen.has(u)) return true;
            const abs = (v) => {
              try {
                return new URL(v, location.href).href;
              } catch (e) {
                return v || "";
              }
            };
            for (const root of document.querySelectorAll('[id^="calendar_"]')) {
              for (const img of root.querySelectorAll("img")) {
                if (abs(img.currentSrc || img.getAttribute("src")) === u) {
                  seen.add(u);
                  return true;
                }
              }
              for (const el of root.querySelectorAll("[style*='url(']")) {
                const bg = (el.style.backgroundImage || "") + " " + (el.style.background || "");
                if (bg.includes(u) || bg.includes(u.replace(/^https?:/, ""))) {
                  seen.add(u);
                  return true;
                }
              }
            }
            /* "Fill day with photo" never puts the URL on the page first:
             * the portal pre-checks it with a detached Image (checkImage)
             * and paints its "not accessible" placeholder when that
             * fails - which the DOM test above guaranteed (Dave,
             * 2026-09-03). So also ask the DATA: is this URL a photo on
             * any event of any calendar widget on the page? MainCtrl's
             * scope holds every widget's payload; a calendar's events
             * sit in widget.data.events.data[] with their imageUrl. */
            try {
              const ctl = document.querySelector('[ng-controller="MainCtrl"]');
              const sc = ctl && window.angular ? window.angular.element(ctl).scope() : null;
              const pages = [].concat(sc && sc.groups ? sc.groups : [], sc && sc.temppgroups ? sc.temppgroups : []);
              for (const g of pages) {
                for (const w of (g && g.widgets) || []) {
                  if (!/calendar/i.test(String(w && w.contentType))) continue;
                  const ev = w.data && w.data.events;
                  const list = Array.isArray(ev) ? ev : ev && Array.isArray(ev.data) ? ev.data : [];
                  for (const e of list) {
                    if (e && e.imageUrl && abs(e.imageUrl) === u) {
                      seen.add(u);
                      return true;
                    }
                  }
                }
              }
            } catch (e) {
              /* no angular / no data yet: fall through to the block */
            }
            return false;
          }, url);
        } catch (e) {
          inCalendar = false; /* page mid-navigation: block, as before */
        }
        if (inCalendar) return route.continue();
      }
      /* 204 rather than abort: a blocked prefetch should look answered,
       * not failed, so the portal's own error paths stay quiet */
      return route.fulfill({ status: 204, body: "" });
    });
    if (!PREVIEW_DIR) return;
    this.log("*** serving painted-mode portal files from " + PREVIEW_DIR + " (pre-merge) ***");
    for (const preview of PREVIEW_FILES) {
      await this.page.route(preview.match, (route) =>
        route.fulfill({
          contentType: "application/javascript",
          body: fs.readFileSync(path.join(PREVIEW_DIR, preview.file), "utf8"),
        }),
      );
    }
    /* the deployed index.html does not load paintedMode.js yet */
    await this.page.addInitScript({ path: path.join(PREVIEW_DIR, PREVIEW_FILES[0].file) });
  }

  /* Is this URL a photo the PORTAL paints into the still - the single
   * photo of an image widget (portal: mmPaintedSinglePhoto)? The portal
   * marks the layer with data-mm-photo-url before it asks for the photo,
   * so the answer is there by the time the request reaches a route. */
  async portalPaintsPhoto(url) {
    if (!this.domParsed) return false;
    try {
      return await this.page.evaluate((u) => {
        const abs = (v) => {
          try {
            return new URL(v, location.href).href;
          } catch (e) {
            return v || "";
          }
        };
        for (const el of document.querySelectorAll("[data-mm-photo-url]")) {
          if (abs(el.getAttribute("data-mm-photo-url")) === u) return true;
        }
        return false;
      }, url);
    } catch (e) {
      return false; /* page mid-navigation: block, as before */
    }
  }

  /* The network's view of one image URL (see imageLoads). Asking keeps
   * the entry fresh, so a photo checked at every capture is never the
   * one dropped when the map is full. */
  imageLoad(url) {
    const entry = this.imageLoads && this.imageLoads.get(url);
    if (!entry) return { seen: false, inflight: 0, ok: false };
    this.imageLoads.delete(url);
    this.imageLoads.set(url, entry);
    return { seen: true, inflight: entry.inflight, ok: entry.ok };
  }

  /* Serve individual local files over the deployed portal's own. */
  async installPatches() {
    if (!PATCH_DIR) return;
    const files = patchFiles(PATCH_DIR, "");
    if (!files.length) return;
    this.log("*** patching " + files.length + " portal file(s) from " + PATCH_DIR + " ***");
    for (const f of files) {
      const suffix = "/" + f.rel;
      await this.page.route(
        (url) => url.pathname.endsWith(suffix),
        (route) =>
          route.fulfill({
            contentType: f.rel.endsWith(".css") ? "text/css" : "application/javascript",
            body: fs.readFileSync(f.full, "utf8"),
          }),
      );
      this.log("    patched " + f.rel);
    }
  }

  /* Effect elements are born hidden. hideEffects (capture-time inline
   * styles) can only cover elements that exist the moment it runs;
   * leaves, hearts and dropping spiders RESPAWN every second, so
   * anything born between that pass and a page's screenshot was being
   * captured - and since BLOCKED_MEDIA force-fails their art, it was
   * captured as a Chromium broken-image tile (found by the tvOS
   * session, 2026-08-26, EFFECT_TILES_BUG.md). A CSS rule has no such
   * timing window, and addInitScript survives the portal's
   * self-reloads, which would drop a one-time <style> injection. Only
   * painted sessions run this file, so real portals keep their
   * effects. */
  async installEffectHide() {
    /* two tags with different lifecycles: effect hiding is permanent,
     * the weather settle is lifted while the cell-weather film rolls -
     * see nativeWidgets for both inventories */
    const nw = require("./nativeWidgets");
    const tags = [
      { id: "mm-capture-hygiene", css: nw.effectHideCss() },
      { id: "mm-weather-settle", css: nw.weatherSettleCss() },
      { id: "mm-scroll-park", css: nw.scrollParkCss() },
      { id: "mm-idle-repaint", css: nw.idleRepaintCss() },
    ];
    await this.page.addInitScript((list) => {
      const add = () => {
        for (const t of list) {
          const s = document.createElement("style");
          s.id = t.id;
          s.textContent = t.css;
          document.head.appendChild(s);
        }
        /* idle until a capture says otherwise (capture.js toggles it) */
        document.documentElement.classList.add("mm-idle");
      };
      if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", add);
      else add();
    }, tags);
  }

  async installSignalBridge() {
    await this.page.exposeFunction("__mmSignal", (message) => this.onSignal(message));
    await this.page.addInitScript(() => {
      window.addEventListener("mm-screenshot-ready", (e) => {
        try {
          window.__mmSignal(e.detail);
        } catch (err) {}
      });
    });
  }

  onSignal(message) {
    if (!message || typeof message.seq !== "number") return;
    /* seq only increases within one document. A LOWER seq means the
     * portal reloaded itself (restart-display push, orientation change)
     * and started counting again - resync, or every signal after a
     * self-reload would be dropped as stale and the display would go
     * quiet until the catch-up render. */
    if (message.seq < this.lastSeq) this.lastSeq = 0;
    if (message.seq === this.lastSeq) return;
    this.lastSeq = message.seq;
    const waiters = this.waiters.splice(0);
    for (const w of waiters) {
      if (w.pred && !w.pred(message)) {
        this.waiters.push(w); /* not what this waiter is waiting for */
        continue;
      }
      clearTimeout(w.timer);
      w.resolve(message);
    }
    if (this.opts.onChange) {
      try {
        this.opts.onChange(message);
      } catch (e) {
        this.log("onChange failed:", e.message);
      }
    }
  }

  /* Resolves once the portal has stopped signalling for quietMs - a boot
   * or a layout change lands as a BURST (the layout applies, then each
   * widget reports as it draws; a calendar arrives ~2.4s after the rest),
   * so capturing on the first signal photographs a page that is still
   * filling in. This waits out the stream rather than inspecting the DOM:
   * still the portal telling us, just all of what it said.
   * Returns the last signal seen, or null if none arrived at all. */
  async waitForQuiet(quietMs, capMs) {
    const quiet = quietMs || 1200;
    const deadline = Date.now() + (capMs || 20000);
    let last = null;
    while (Date.now() < deadline) {
      const next = await this.nextSignal(Math.min(quiet, deadline - Date.now()));
      if (!next) break;
      last = next;
    }
    return last;
  }

  /* Resolves on the portal's next settled state, or null at the timeout.
   * Never throws: a display must not stall because one signal was late.
   * An optional predicate keeps waiting through signals it rejects - a
   * caller waiting for its OWN operation to finish must not be satisfied
   * by unrelated data landing in between. */
  nextSignal(ms, pred) {
    return new Promise((resolve) => {
      const w = { resolve, pred };
      w.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w);
        resolve(null);
      }, ms || 15000);
      this.waiters.push(w);
    });
  }

  async pageCount() {
    try {
      return await this.page.evaluate(() => (window.mmScreenshot ? window.mmScreenshot.pageCount() : 1));
    } catch (e) {
      return 1;
    }
  }

  /* what zone the page is actually running in vs what the display's
   * settings say it should be - the caller reconciles them */
  async timezones() {
    try {
      return await this.page.evaluate(() => ({
        effective: Intl.DateTimeFormat().resolvedOptions().timeZone || null,
        display: window.mmScreenshot && window.mmScreenshot.timeZoneId ? window.mmScreenshot.timeZoneId() : null,
      }));
    } catch (e) {
      return null;
    }
  }

  /* Step to a page and wait for it to draw. One live portal serves every
   * page, instead of booting a browser per page as the old renderer did.
   * Wait for THIS SWAP'S completion signal: source "page" AND the target
   * page index (a swap signal reports the page that finished entering).
   * Anything looser let the capture photograph the crossfade - a data
   * push landing mid-fade, or the PREVIOUS step's own late "page" signal
   * - and the picture was mostly the OLD page. That is how every
   * "page 1" published as page 0. */
  async gotoPage(index) {
    /* 20s: the page announcement itself waits for the target page's
     * deferred widgets (calendar init) with a 10s safety cap */
    const settled = this.nextSignal(20000, (m) => m.source === "page" && m.pageIndex === index);
    const ok = await this.page.evaluate(
      (i) => (window.mmScreenshot ? window.mmScreenshot.gotoPage(i) : false),
      index,
    );
    if (!ok) return false;
    /* that signal IS the completion - the portal emits it only once the
     * swap is fully on screen (transitions, images, spinners settled).
     * No quiet-timer after it: the portal is the only readiness source. */
    await settled;
    return true;
  }

  /* ---- gestures -----------------------------------------------------
   * The portal is LIVE here, so its own click and swipe bindings work -
   * no invoking Angular handlers by hand, and no intercepting the
   * backend's socket reply to work out when the result arrived. Dispatch
   * the gesture, then wait for the portal to say it has redrawn.
   *
   * Coordinates arrive in canvas space, which is also this page's CSS
   * viewport, so they need no scaling.
   * ------------------------------------------------------------------ */

  async tap(x, y, id) {
    const hit = await this.page.evaluate(
      (pt) => {
        const boxes = [...document.querySelectorAll("input.todocheckbox")].filter(
          (c) => getComputedStyle(c).visibility !== "hidden",
        );
        const taskOf = (c) => {
          const sc = window.angular.element(c).scope();
          const model = (c.getAttribute("ng-model") || "").replace(/\.status\s*$/, "");
          return sc && model ? sc.$eval(model) : null;
        };
        /* identity beats geometry: the list reshuffles as items complete,
         * so the row the user pressed may have moved since that render */
        let el = null;
        if (pt.id) {
          el = boxes.find((c) => {
            const t = taskOf(c);
            return t && String(t.id) === String(pt.id);
          });
        }
        if (!el) {
          const pad = 14;
          el = boxes.find((c) => {
            const r = c.getBoundingClientRect();
            return pt.x >= r.x - pad && pt.x <= r.right + pad && pt.y >= r.y - pad && pt.y <= r.bottom + pad;
          });
        }
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      },
      { x, y, id },
    );
    if (!hit) return { handled: false, reason: "no checkbox for id/point" };
    /* a real click: the portal updates its model, calls the backend and
     * redraws itself, exactly as it does for a finger on a touch TV */
    await this.page.mouse.click(hit.x, hit.y);
    return { handled: true, kind: "tap" };
  }

  async swipe(direction, x, y, id) {
    const type = direction === "swipeup" ? "swipeup" : "swipedown";
    const fired = await this.page.evaluate(
      ({ pt, type }) => {
        const els = [...document.querySelectorAll("[ng-swipe-up][ng-swipe-down]")].filter(
          (e) => getComputedStyle(e).visibility !== "hidden" && e.offsetParent !== null,
        );
        let el = null;
        if (pt.id) {
          el = els.find((e) => {
            let w = window.angular.element(e).scope();
            while (w && !w.widgetData) w = w.$parent;
            return w && w.widgetData && String(w.widgetData.widgetSettingId) === String(pt.id);
          });
        }
        if (!el) {
          el = els.find((e) => {
            const r = e.getBoundingClientRect();
            return pt.x >= r.x && pt.x <= r.right && pt.y >= r.y && pt.y <= r.bottom;
          });
        }
        if (!el) return { ok: false, reason: "no swipe surface for id/point" };
        const attr = type === "swipeup" ? "ng-swipe-up" : "ng-swipe-down";
        const expr = el.getAttribute(attr);
        if (!expr) return { ok: false, reason: "no " + attr + " on surface" };
        const sc = window.angular.element(el).scope();
        if (!sc) return { ok: false, reason: "no scope on surface" };
        /* the marker updateCalendarView checks for: it means "move the
         * date range", not "scroll the widget" */
        const evt = {
          type: type,
          target: el,
          pointerType: "touch",
          mangoMirrorRemoteGesture: "arrowDoubleTap",
          preventDefault() {},
          stopPropagation() {},
        };
        const run = () => sc.$eval(expr, { $event: evt });
        const inDigest = !!(sc.$root && sc.$root.$$phase) || !!sc.$$phase;
        if (inDigest) run();
        else sc.$apply(run);
        return { ok: true };
      },
      { pt: { x, y, id }, type },
    );
    if (!fired.ok) return { handled: false, reason: fired.reason };
    return { handled: true, kind: "calendar", direction: type };
  }

  consoleTail() {
    return (this.console || []).slice(-12);
  }

  async close(why) {
    this.ready = false;
    const browser = this.browser;
    this.browser = null;
    this.page = null;
    if (!browser) return;
    this.log("live portal closing (" + why + ")");
    try {
      await browser.close();
    } catch (e) {}
  }

  /* close with a deadline, then the process signal: a browser whose
   * close hangs is exactly the browser that failed to open */
  async kill(why) {
    const browser = this.browser;
    const proc = browser && browser.process ? browser.process() : null;
    const closed = this.close(why + ", killing");
    const timeout = new Promise((r) => setTimeout(r, 5000));
    await Promise.race([closed, timeout]);
    try {
      if (proc && proc.exitCode === null) proc.kill("SIGKILL");
    } catch (e) {}
  }
}

module.exports = { LivePortal, BLOCKED_MEDIA };
