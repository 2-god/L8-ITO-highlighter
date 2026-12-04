// ==UserScript==
// @author         2god
// @name           IITC plugin: L8 ITO Portal Highlighter (laser)
// @category       Highlighter
// @namespace      https://iitc.app/
// @updateURL      https://github.com/2-god/L8-ITO-highlighter/raw/main/L8-ITO-highlighter-laser.user.js
// @downloadURL    https://github.com/2-god/L8-ITO-highlighter/raw/main/L8-ITO-highlighter-laser.user.js
// @version        0.3.1
// @description    Draws a ring around L8 portals that have an Ito En Transmuter (+/-) mod installed, with laser beams when a check finishes
// @id             highlight-ito-portals-laser
// @match          https://intel.ingress.com/*
// @match          https://intel-x.ingress.com/*
// @icon           https://github.com/2-god/L8-ITO-highlighter/raw/main/ito.svg
// @grant          none
// ==/UserScript==

/* global L -- eslint */

function wrapper(plugin_info) {
  // ensure plugin framework is there, even if iitc is not yet loaded
  if (typeof window.plugin !== 'function') window.plugin = function () {};

  const HIGHLIGHTER_NAME = 'L8 ITO mods (laser)';
  const LEVEL = 8;
  // below this zoom too many L8 portals are visible to fetch details for each of them
  const MIN_ZOOM = 13;
  // pause between portal detail requests, picked at random between these bounds (in ms)
  const REQUEST_DELAY_MIN = 300;
  const REQUEST_DELAY_MAX = 600;
  // give up on a request that never settles
  const REQUEST_TIMEOUT = 30000;
  // don't retry a failed portal for this long
  const FAILURE_BACKOFF = 5 * 60 * 1000;

  const RING_WEIGHT = 4;
  // pixels between the portal marker's edge and the ring
  const RING_GAP = 4;

  // draw laser beams from the progress notification to the ITO portals in view when a check finishes
  const LASER_ON_FINISH = true;
  // how long the "done" notification stays up (in ms)
  const DONE_VISIBLE = 3000;

  const COLORS = {
    both: '#ff00ff',
    minus: '#00e5ff',
    plus: '#ff00aa',
  };

  const self = {};
  window.plugin.highlightItoPortalsLaser = self;

  self.active = false;
  self.queue = [];
  self.pending = null;
  self.pendingTimer = null;
  self.nextTimer = null;
  self.failed = new Map(); // guid -> time of failure
  self.rings = new Map(); // guid -> L.CircleMarker
  self.run = null; // progress of the current check: { done, found, failed, total }
  self.zoomHintShown = false;

  function requestDetails(guid) {
    const details = (window.IITC && window.IITC.portal && window.IITC.portal.details) || window.portalDetail;
    return details.request(guid);
  }

  function getCachedDetails(guid) {
    const details = (window.IITC && window.IITC.portal && window.IITC.portal.details) || window.portalDetail;
    return details && details.isFresh && details.isFresh(guid) ? details.get(guid) : undefined;
  }

  /**
   * Mods of a portal, or undefined when the full portal details haven't been loaded yet.
   * IITC drops `mods` from the marker data as soon as the portal changes (newer timestamp),
   * so a portal that got (un)modded is automatically re-checked.
   */
  self.getMods = function (portal) {
    const data = portal.options.data || {};
    if (Array.isArray(data.mods)) return data.mods;

    const cached = getCachedDetails(portal.options.guid);
    if (cached && Array.isArray(cached.mods) && cached.timestamp >= data.timestamp) return cached.mods;

    return undefined;
  };

  /** 'plus' | 'minus' | 'both' | null (no ITO) | undefined (unknown yet) */
  self.getItoType = function (portal) {
    const mods = self.getMods(portal);
    if (!mods) return undefined;

    let plus = false;
    let minus = false;
    mods.forEach((mod) => {
      if (!mod || !mod.name || !/transmuter/i.test(mod.name)) return;
      if (mod.name.includes('+')) plus = true;
      if (mod.name.includes('-')) minus = true;
    });

    if (plus && minus) return 'both';
    if (plus) return 'plus';
    if (minus) return 'minus';
    return null;
  };

  self.isCandidate = function (portal) {
    return portal && portal.options && portal.options.level === LEVEL;
  };

  // --- rings ---

  /** ring radius in pixels: just outside the portal marker, which scales with zoom (and is larger on mobile) */
  self.ringRadius = function (portal) {
    let radius = portal.options.radius;
    const IITC = window.IITC;
    if (L.PortalMarker && L.PortalMarker.LEVEL_TO_RADIUS && IITC && IITC.portal && IITC.portal.marker && IITC.portal.marker.scale) {
      // computed rather than read from the marker, so it's already correct while handling zoomend
      radius = L.PortalMarker.LEVEL_TO_RADIUS[portal.options.level] * IITC.portal.marker.scale();
    }
    return (radius || 11) + RING_GAP + RING_WEIGHT / 2;
  };

  self.removeRing = function (guid) {
    const ring = self.rings.get(guid);
    if (ring) {
      self.layer.removeLayer(ring);
      self.rings.delete(guid);
    }
  };

  /** add, update or remove the ring of one portal to match its current data */
  self.updateRing = function (guid, portal = window.portals[guid]) {
    const type = self.isCandidate(portal) ? self.getItoType(portal) : null;
    if (!type) {
      self.removeRing(guid);
      return;
    }

    const style = { radius: self.ringRadius(portal), color: COLORS[type] };
    const ring = self.rings.get(guid);
    if (ring) {
      ring.setLatLng(portal.getLatLng());
      ring.setStyle(style);
      ring.setRadius(style.radius);
    } else {
      const newRing = L.circleMarker(
        portal.getLatLng(),
        L.extend({ weight: RING_WEIGHT, opacity: 1, fill: false, interactive: false }, style)
      );
      self.rings.set(guid, newRing);
      self.layer.addLayer(newRing);
    }
  };

  self.updateAllRings = function () {
    self.rings.forEach((ring, guid) => {
      if (!window.portals[guid]) self.removeRing(guid);
    });
    Object.keys(window.portals).forEach((guid) => self.updateRing(guid));
  };

  // --- progress notification ---

  const STYLE = `
    .ito-hl-toast {
      position: absolute;
      top: calc(10px + env(safe-area-inset-top, 0px));
      left: 50%;
      z-index: 1001;
      transform: translate(-50%, -10px);
      opacity: 0;
      transition: opacity 0.2s ease, transform 0.2s ease;
      pointer-events: none;
      box-sizing: border-box;
      min-width: 200px;
      max-width: calc(100% - 32px);
      padding: 6px 12px 7px;
      border: 1px solid rgba(0, 229, 255, 0.35);
      border-radius: 8px;
      background: rgba(6, 18, 26, 0.9);
      box-shadow: 0 2px 12px rgba(0, 0, 0, 0.5);
      color: #e6f7ff;
      font: 13px/1.35 -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-variant-numeric: tabular-nums;
      text-align: center;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .ito-hl-toast.ito-hl-show { opacity: 1; transform: translate(-50%, 0); }
    .ito-hl-toast b { color: #fff; font-weight: 600; }
    .ito-hl-toast .ito-hl-found { color: #ff5fd2; font-weight: 600; }
    .ito-hl-toast .ito-hl-failed { color: #ffb347; }
    .ito-hl-bar {
      height: 3px;
      margin-top: 5px;
      border-radius: 2px;
      background: rgba(255, 255, 255, 0.12);
      overflow: hidden;
    }
    .ito-hl-fill {
      width: 0;
      height: 100%;
      background: linear-gradient(90deg, #00e5ff, #ff00aa);
      transition: width 0.25s ease;
    }
    .ito-hl-toast.ito-hl-nobar .ito-hl-bar { display: none; }
  `;

  const toast = { el: null, text: null, fill: null, hideTimer: null };

  function ensureToast() {
    if (toast.el) return;
    if (!document.getElementById('ito-hl-style')) {
      const style = document.createElement('style');
      style.id = 'ito-hl-style';
      style.textContent = STYLE;
      document.head.appendChild(style);
    }
    toast.el = document.createElement('div');
    toast.el.className = 'ito-hl-toast';
    toast.text = document.createElement('div');
    const bar = document.createElement('div');
    bar.className = 'ito-hl-bar';
    toast.fill = document.createElement('div');
    toast.fill.className = 'ito-hl-fill';
    bar.appendChild(toast.fill);
    toast.el.append(toast.text, bar);
    // inside the map container, so it's centered over the map on desktop and mobile alike
    window.map.getContainer().appendChild(toast.el);
  }

  /** show the notification; progress is 0..1, or null to hide the bar */
  self.showToast = function (html, progress) {
    ensureToast();
    clearTimeout(toast.hideTimer);
    toast.text.innerHTML = html;
    toast.el.classList.toggle('ito-hl-nobar', progress === null);
    if (progress !== null) toast.fill.style.width = Math.round(progress * 100) + '%';
    toast.el.classList.add('ito-hl-show');
  };

  self.hideToast = function (delay = 0) {
    if (!toast.el) return;
    clearTimeout(toast.hideTimer);
    toast.hideTimer = setTimeout(() => toast.el.classList.remove('ito-hl-show'), delay);
  };

  function plural(count, word) {
    return count + ' ' + word + (count === 1 ? '' : 's');
  }

  function foundHtml(run) {
    let html = '';
    if (run.found) html += ' · <span class="ito-hl-found">' + run.found + ' with ITO</span>';
    if (run.failed) html += ' · <span class="ito-hl-failed">' + run.failed + ' failed</span>';
    return html;
  }

  /** re-count the current check after any change to the queue, and finish it once nothing's left */
  self.updateProgress = function () {
    const run = self.run;
    if (!run) return;

    const remaining = self.queue.length + (self.pending ? 1 : 0);
    // the total shrinks or grows when the queue is rebuilt after panning
    run.total = run.done + remaining;
    if (!remaining) {
      self.endRun();
      return;
    }

    self.showToast('Checking L8 portals for ITO · <b>' + run.done + '/' + run.total + '</b>' + foundHtml(run), run.done / run.total);
  };

  self.endRun = function () {
    const run = self.run;
    self.run = null;
    if (!run.done) {
      // everything that was queued got loaded some other way (e.g. by the user) before we got to it
      self.hideToast();
      return;
    }

    self.showToast('ITO check done · ' + plural(run.done, 'portal') + ' checked' + (run.found ? '' : ' · none with ITO') + foundHtml(run), 1);
    const laserTime = LASER_ON_FINISH ? self.fireLasers() : 0;
    self.hideToast(Math.max(DONE_VISIBLE, laserTime + 1000));
  };

  self.cancelRun = function () {
    self.run = null;
    self.hideToast();
  };

  // --- laser beams ---

  const SVG_NS = 'http://www.w3.org/2000/svg';
  // beam travel time, gap between beams and how long the impact rings expand (in ms)
  const BEAM_TIME = 260;
  const BEAM_STAGGER = 70;
  const IMPACT_TIME = 550;
  const MAX_BEAMS = 30;

  function svgEl(name, attrs) {
    const el = document.createElementNS(SVG_NS, name);
    Object.keys(attrs).forEach((key) => el.setAttribute(key, attrs[key]));
    return el;
  }

  /**
   * Fire beams from the notification to every ITO ring in view (or sweep a scan line down the map
   * when there are none). Returns how long the animation runs, in ms.
   */
  self.fireLasers = function () {
    if (!toast.el || !toast.el.animate) return 0;
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return 0;

    const map = window.map;
    const container = map.getContainer();
    const containerRect = container.getBoundingClientRect();
    const toastRect = toast.el.getBoundingClientRect();
    const origin = {
      x: toastRect.left + toastRect.width / 2 - containerRect.left,
      // the notification is still sliding in on short checks, so aim from where it ends up
      y: toastRect.bottom - containerRect.top,
    };

    const bounds = map.getBounds();
    const targets = [];
    self.rings.forEach((ring) => {
      if (bounds.contains(ring.getLatLng())) {
        const point = map.latLngToContainerPoint(ring.getLatLng());
        targets.push({ x: point.x, y: point.y, color: ring.options.color, radius: ring.options.radius });
      }
    });
    // nearest first, so the beams ripple outwards
    targets.sort((a, b) => Math.hypot(a.x - origin.x, a.y - origin.y) - Math.hypot(b.x - origin.x, b.y - origin.y));
    targets.length = Math.min(targets.length, MAX_BEAMS);

    const svg = svgEl('svg', { width: '100%', height: '100%' });
    svg.style.cssText = 'position:absolute;inset:0;z-index:1000;pointer-events:none;overflow:visible';
    const defs = svgEl('defs', {});
    // sized to the map rather than the shape: a perfectly horizontal or vertical line has no height or width,
    // which would clip a shape-sized blur away entirely
    const glow = svgEl('filter', { id: 'ito-hl-glow', filterUnits: 'userSpaceOnUse', x: '-10%', y: '-10%', width: '120%', height: '120%' });
    glow.appendChild(svgEl('feGaussianBlur', { stdDeviation: '3' }));
    defs.appendChild(glow);
    svg.appendChild(defs);
    container.appendChild(svg);

    let duration;
    if (targets.length) {
      targets.forEach((target, i) => {
        const delay = i * BEAM_STAGGER;
        const length = Math.hypot(target.x - origin.x, target.y - origin.y);
        const beam = svgEl('g', {});
        const line = { x1: origin.x, y1: origin.y, x2: target.x, y2: target.y, 'stroke-linecap': 'round', 'stroke-dasharray': length };
        const halo = svgEl('line', L.extend({ stroke: target.color, 'stroke-width': 7, filter: 'url(#ito-hl-glow)' }, line));
        const core = svgEl('line', L.extend({ stroke: '#fff', 'stroke-width': 1.5 }, line));
        beam.append(halo, core);
        svg.appendChild(beam);

        const travel = [{ strokeDashoffset: length }, { strokeDashoffset: 0 }];
        const travelTiming = { duration: BEAM_TIME, delay, easing: 'cubic-bezier(0.5, 0, 1, 1)', fill: 'both' };
        halo.animate(travel, travelTiming);
        core.animate(travel, travelTiming);
        beam.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 400, delay: delay + BEAM_TIME + 100, fill: 'both' });

        // impact: a white flash and a ring in the portal's colour expanding from the ITO ring
        const hit = delay + BEAM_TIME;
        const flash = svgEl('circle', { cx: target.x, cy: target.y, r: target.radius * 0.7, fill: '#fff' });
        const shock = svgEl('circle', { cx: target.x, cy: target.y, r: target.radius, fill: 'none', stroke: target.color, 'stroke-width': 3 });
        [flash, shock].forEach((el) => {
          // hidden until the beam hits: the animations only hold their end state, not their start
          el.style.opacity = '0';
          el.style.transformBox = 'fill-box';
          el.style.transformOrigin = 'center';
          svg.appendChild(el);
        });
        flash.animate([{ opacity: 0.9, transform: 'scale(1)' }, { opacity: 0, transform: 'scale(1.4)' }], { duration: 250, delay: hit, fill: 'forwards' });
        shock.animate([{ opacity: 1, transform: 'scale(1)' }, { opacity: 0, transform: 'scale(2.6)' }], {
          duration: IMPACT_TIME,
          delay: hit,
          easing: 'cubic-bezier(0, 0, 0.3, 1)',
          fill: 'forwards',
        });
      });
      duration = (targets.length - 1) * BEAM_STAGGER + BEAM_TIME + IMPACT_TIME;
    } else {
      // nothing to hit: a scan line sweeps down the map from the notification
      const width = container.clientWidth;
      const height = container.clientHeight;
      const sweep = svgEl('g', {});
      sweep.appendChild(svgEl('line', { x1: 0, y1: 0, x2: width, y2: 0, stroke: '#00e5ff', 'stroke-width': 8, filter: 'url(#ito-hl-glow)' }));
      sweep.appendChild(svgEl('line', { x1: 0, y1: 0, x2: width, y2: 0, stroke: '#fff', 'stroke-width': 1.5 }));
      svg.appendChild(sweep);
      duration = 900;
      sweep.animate(
        [
          { transform: `translateY(${origin.y}px)`, opacity: 0 },
          { transform: `translateY(${origin.y + 30}px)`, opacity: 1, offset: 0.1 },
          { transform: `translateY(${height * 0.8}px)`, opacity: 0.8, offset: 0.8 },
          { transform: `translateY(${height}px)`, opacity: 0 },
        ],
        { duration, easing: 'ease-in', fill: 'both' }
      );
    }

    // the beams are drawn in screen space, so drop them as soon as the map moves
    const remove = () => {
      clearTimeout(timer);
      map.off('movestart', remove);
      svg.remove();
    };
    const timer = setTimeout(remove, duration + 50);
    map.on('movestart', remove);

    return duration;
  };

  // --- detail fetching queue ---

  self.clearQueue = function () {
    self.queue = [];
    clearTimeout(self.nextTimer);
    self.nextTimer = null;
  };

  /** rebuild the queue from visible L8 portals whose mods are still unknown, nearest to the center first */
  self.scan = function () {
    self.clearQueue();
    // the highlighter can be selected while plugins boot, before the map has a view
    if (!self.active || !window.map._loaded) return;

    if (window.map.getZoom() < MIN_ZOOM) {
      self.updateProgress();
      // say once per zoom-out why nothing happens, rather than leaving it up
      if (!self.zoomHintShown && !self.run) {
        self.zoomHintShown = true;
        self.showToast('Zoom in further to check L8 portals for ITO mods', null);
        self.hideToast(DONE_VISIBLE);
      }
      return;
    }
    self.zoomHintShown = false;

    const bounds = window.map.getBounds();
    const center = window.map.getCenter();
    const now = Date.now();

    self.queue = Object.keys(window.portals)
      .filter((guid) => {
        const portal = window.portals[guid];
        if (!self.isCandidate(portal)) return false;
        if (!bounds.contains(portal.getLatLng())) return false;
        if (self.getMods(portal)) return false;
        if (guid === self.pending) return false;
        const failedAt = self.failed.get(guid);
        return !failedAt || now - failedAt > FAILURE_BACKOFF;
      })
      .map((guid) => ({ guid, dist: center.distanceTo(window.portals[guid].getLatLng()) }))
      .sort((a, b) => a.dist - b.dist)
      .map((item) => item.guid);

    if (self.queue.length && !self.run) self.run = { done: 0, found: 0, failed: 0, total: 0 };
    self.updateProgress();
    self.processNext(0);
  };

  self.randomDelay = function () {
    const min = Math.min(REQUEST_DELAY_MIN, REQUEST_DELAY_MAX);
    const max = Math.max(REQUEST_DELAY_MIN, REQUEST_DELAY_MAX);
    return min + Math.round(Math.random() * (max - min));
  };

  self.processNext = function (delay) {
    if (self.pending || self.nextTimer || !self.queue.length) return;
    self.nextTimer = setTimeout(() => {
      self.nextTimer = null;
      self.process();
    }, delay);
  };

  self.process = function () {
    if (!self.active || self.pending) return;

    let guid;
    while ((guid = self.queue.shift())) {
      const portal = window.portals[guid];
      // portal may have been removed or loaded meanwhile (e.g. the user clicked it)
      if (self.isCandidate(portal) && !self.getMods(portal)) break;
    }
    if (!guid) {
      self.updateProgress();
      return;
    }

    self.pending = guid;

    const finish = (success) => {
      if (self.pending !== guid) return; // already timed out
      clearTimeout(self.pendingTimer);
      self.pendingTimer = null;
      self.pending = null;
      if (success) self.failed.delete(guid);
      else self.failed.set(guid, Date.now());
      if (self.run) {
        self.run.done++;
        if (!success) self.run.failed++;
        else if (self.isCandidate(window.portals[guid]) && self.getItoType(window.portals[guid])) self.run.found++;
      }
      self.processNext(self.randomDelay());
      self.updateProgress();
    };

    self.pendingTimer = setTimeout(() => finish(false), REQUEST_TIMEOUT);

    // on success IITC updates the portal marker with the full details, which re-runs
    // the highlighter for it and draws the ring, so there's nothing to draw here
    try {
      requestDetails(guid)
        .done(() => finish(true))
        .fail(() => finish(false));
    } catch (e) {
      console.error('[' + HIGHLIGHTER_NAME + '] detail request failed', e);
      finish(false);
    }
  };

  self.setSelected = function (selected) {
    self.active = selected;
    if (selected) {
      window.map.addLayer(self.layer);
      self.updateAllRings();
      self.scan();
    } else {
      self.clearQueue();
      self.cancelRun();
      window.map.removeLayer(self.layer);
      self.layer.clearLayers();
      self.rings.clear();
    }
  };

  /**
   * IITC calls this for every portal whenever its marker is (re)styled: when it's loaded or changed,
   * when its full details arrive and on zoom. The portal itself is left as is; we only draw the ring.
   */
  self.highlight = function (data) {
    // (also runs for new portals before they're in window.portals, hence passing the marker along)
    self.updateRing(data.portal.options.guid, data.portal);
  };

  function setup() {
    // the rings live in their own layer group, which is only on the map while the highlighter is selected
    self.layer = new L.LayerGroup();

    window.addPortalHighlighter(HIGHLIGHTER_NAME, {
      highlight: self.highlight,
      setSelected: self.setSelected,
    });

    window.addHook('portalRemoved', (data) => self.removeRing(data.portal.options.guid));

    // portal markers change size with zoom, so the rings have to follow
    window.map.on('zoomend', () => {
      self.rings.forEach((ring, guid) => self.updateRing(guid));
    });

    let moveTimer = null;
    window.map.on('moveend', () => {
      clearTimeout(moveTimer);
      moveTimer = setTimeout(self.scan, 500);
    });
    window.addHook('mapDataRefreshEnd', () => {
      if (!self.active) return;
      self.updateAllRings();
      self.scan();
    });
  }

  setup.info = plugin_info; // add the script info data to the function as a property
  if (!window.bootPlugins) window.bootPlugins = [];
  window.bootPlugins.push(setup);
  // if IITC has already booted, immediately run the 'setup' function
  if (window.iitcLoaded && typeof setup === 'function') setup();
} // wrapper end

// inject code into site context
// (inside a function: IITC Mobile runs all plugins in one global scope, where a top-level
// `const script` clashes with the `var script` every other plugin declares and stops this file from loading)
(function () {
  const script = document.createElement('script');
  const info = {};
  if (typeof GM_info !== 'undefined' && GM_info && GM_info.script) {
    info.script = { version: GM_info.script.version, name: GM_info.script.name, description: GM_info.script.description };
  }
  script.appendChild(document.createTextNode('(' + wrapper + ')(' + JSON.stringify(info) + ');'));
  (document.body || document.head || document.documentElement).appendChild(script);
})();
