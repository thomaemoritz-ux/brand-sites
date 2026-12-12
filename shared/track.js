/*
 * Engagement tracking (shared by all pages, identical in both variants).
 *
 * Sends to window.parent (only when the page is framed), targetOrigin "*":
 *   { type: "study-tracking", site, maxScroll, imgTotal, imgSeen, lblSeen, clicks }
 *
 *   site      velora | nordfeld | arlowe | novae (from the folder name)
 *   maxScroll deepest visible point (viewport bottom) in % of the page height
 *   imgTotal  number of <media-frame> images on the page
 *   imgSeen   images that were loaded and, for at least 500 ms, at least 50 %
 *             visible or (if taller than the frame) filling at least 50 % of
 *             the frame height; areas behind fixed/sticky headers do not count
 *   lblSeen   same for the corner badges (always 0 in variant "a")
 *   clicks    clicks / taps (primary pointer releases; scroll gestures excluded)
 *
 * Values are cumulative per site and variant within the browser tab
 * (sessionStorage, optional ?sid=<id> to separate sessions) and are sent on
 * every change (at most once per second) and on pagehide.
 */
(function () {
  "use strict";

  var SITES = ["velora", "nordfeld", "arlowe", "novae"];
  var segments = window.location.pathname.split("/").filter(Boolean);
  var site = "";
  segments.forEach(function (s) {
    if (SITES.indexOf(s) !== -1) site = s;
  });

  var variant = window.PAGE_VARIANT === "b" ? "b" : "a";
  var sid = "";
  try {
    sid = (new URLSearchParams(window.location.search).get("sid") || "").slice(0, 64);
  } catch (e) {
    sid = "";
  }
  var KEY = "st:" + site + ":" + variant + (sid ? ":" + sid : "");

  var framed;
  try {
    framed = window.self !== window.top;
  } catch (e) {
    framed = true;
  }

  /* ---- state (restored from sessionStorage if available) ---- */
  var state = { maxScroll: 0, img: {}, lbl: {}, clicks: 0 };
  try {
    var saved = JSON.parse(window.sessionStorage.getItem(KEY) || "null");
    if (saved && typeof saved === "object") {
      state.maxScroll = Math.min(100, Math.max(0, Number(saved.maxScroll) || 0));
      state.img = saved.img && typeof saved.img === "object" ? saved.img : {};
      state.lbl = saved.lbl && typeof saved.lbl === "object" ? saved.lbl : {};
      state.clicks = Math.max(0, Number(saved.clicks) || 0);
    }
  } catch (e) {
    /* storage unavailable: keep values for this page view only */
  }
  function save() {
    try {
      window.sessionStorage.setItem(KEY, JSON.stringify(state));
    } catch (e) {
      /* ignore */
    }
  }

  /* ---- sending (throttled to once per second) ---- */
  var frames = [];
  var badges = [];
  var lastSent = "";
  var lastTime = 0;
  var timer = null;

  function size(o) {
    return Object.keys(o).length;
  }
  function payload() {
    return {
      type: "study-tracking",
      site: site,
      maxScroll: state.maxScroll,
      imgTotal: frames.length,
      imgSeen: Math.min(size(state.img), frames.length || size(state.img)),
      lblSeen: variant === "b" ? Math.min(size(state.lbl), badges.length || size(state.lbl)) : 0,
      clicks: state.clicks
    };
  }
  function sendNow(force) {
    timer = null;
    var data = payload();
    var text = JSON.stringify(data);
    if (!framed || (!force && text === lastSent)) return;
    lastSent = text;
    lastTime = Date.now();
    try {
      window.parent.postMessage(data, "*");
    } catch (e) {
      /* ignore */
    }
  }
  function changed() {
    save();
    if (timer) return;
    var wait = Math.max(0, 1000 - (Date.now() - lastTime));
    timer = window.setTimeout(function () {
      sendNow(false);
    }, wait);
  }

  /* ---- scroll depth ---- */
  function measure() {
    var doc = document.documentElement;
    var total = Math.max(doc.scrollHeight, document.body ? document.body.scrollHeight : 0);
    if (!total) return;
    var seen = (window.pageYOffset || doc.scrollTop || 0) + window.innerHeight;
    var pct = Math.min(100, Math.round((seen / total) * 100));
    if (pct > state.maxScroll) {
      state.maxScroll = pct;
      changed();
    }
  }
  window.addEventListener("scroll", measure, { passive: true });
  window.addEventListener("resize", measure, { passive: true });
  window.addEventListener("touchend", measure, { passive: true });
  window.setInterval(measure, 1000); // catches momentum scrolling on touch devices

  /* ---- clicks / taps ---- */
  if (window.PointerEvent) {
    document.addEventListener(
      "pointerup",
      function (e) {
        if (e.isPrimary === false) return;
        if (e.pointerType === "mouse" && e.button !== 0) return;
        state.clicks += 1;
        changed();
      },
      true
    );
  } else {
    document.addEventListener(
      "click",
      function () {
        state.clicks += 1;
        changed();
      },
      true
    );
  }

  /* ---- visibility ----
     An element counts as seen when it is loaded and, for at least 500 ms
     without interruption, at least 50 % of it is visible (or, if it is taller
     than the free viewport, it fills at least 50 % of the free viewport
     height). "Free viewport" excludes fixed or sticky bars at the top (site
     headers), so a badge hidden behind a header is not counted. An
     IntersectionObserver additionally confirms that the element is inside the
     visible part of the frame. */
  var bars = [];
  function findBars() {
    bars = Array.prototype.filter.call(document.querySelectorAll("body *"), function (el) {
      var p = window.getComputedStyle(el).position;
      return p === "fixed" || p === "sticky";
    });
  }
  function topCover() {
    var bottom = 0;
    bars.forEach(function (el) {
      var cs = window.getComputedStyle(el);
      if (cs.visibility === "hidden" || cs.display === "none" || Number(cs.opacity) === 0) return;
      var r = el.getBoundingClientRect();
      if (r.top <= 1 && r.bottom > 0 && r.width >= 0.5 * window.innerWidth) bottom = Math.max(bottom, r.bottom);
    });
    return bottom;
  }
  function loaded(img) {
    return !!img && img.complete && img.naturalWidth > 0;
  }

  var tracked = [];
  function watch(list, pick, store) {
    list.forEach(function (el, i) {
      var t = { el: el, img: pick(el), store: store, i: i, inFrame: !("IntersectionObserver" in window), since: 0 };
      tracked.push(t);
    });
  }
  function startObserver() {
    if (!("IntersectionObserver" in window)) return;
    var io = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (entry) {
          tracked.forEach(function (t) {
            if (t.el === entry.target) t.inFrame = entry.isIntersecting;
          });
        });
      },
      { threshold: [0, 0.01, 0.25, 0.5, 0.75, 1] }
    );
    tracked.forEach(function (t) {
      io.observe(t.el);
    });
  }
  function visibleEnough(t, cover, vw, vh) {
    var r = t.el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    var visW = Math.min(r.right, vw) - Math.max(r.left, 0);
    var visH = Math.min(r.bottom, vh) - Math.max(r.top, cover, 0);
    if (visW <= 0 || visH <= 0) return false;
    if ((visW * visH) / (r.width * r.height) >= 0.499) return true;
    return visW >= 0.499 * r.width && visH >= 0.5 * (vh - cover);
  }
  function tick() {
    var now = Date.now();
    var hidden = document.visibilityState === "hidden";
    var cover = topCover();
    var vw = window.innerWidth;
    var vh = window.innerHeight;
    var any = false;
    tracked.forEach(function (t) {
      if (t.store[t.i]) return;
      var ok = !hidden && t.inFrame && loaded(t.img) && visibleEnough(t, cover, vw, vh);
      if (!ok) {
        t.since = 0;
        return;
      }
      if (!t.since) t.since = now;
      if (now - t.since >= 500) {
        t.store[t.i] = 1;
        any = true;
      }
    });
    if (any) changed();
  }

  function init() {
    frames = Array.prototype.slice.call(document.querySelectorAll("media-frame"));
    badges = Array.prototype.slice.call(document.querySelectorAll("media-frame > .xi__badge"));
    watch(frames, function (el) {
      return el.querySelector("img:not(.xi__badge)");
    }, state.img);
    watch(badges, function (el) {
      return el;
    }, state.lbl);
    findBars();
    startObserver();
    window.setInterval(tick, 100);
    measure();
    changed();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }

  window.addEventListener("pagehide", function () {
    if (timer) {
      window.clearTimeout(timer);
      timer = null;
    }
    save();
    sendNow(true);
  });
})();
