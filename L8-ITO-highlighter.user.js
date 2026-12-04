// ==UserScript==
// @author         2god
// @name           IITC plugin: L8 ITO Portal Highlighter
// @category       Highlighter
// @namespace      https://iitc.app/
// @updateURL      https://github.com/2-god/L8-ITO-highlighter/raw/main/L8-ITO-highlighter.user.js
// @downloadURL    https://github.com/2-god/L8-ITO-highlighter/raw/main/L8-ITO-highlighter.user.js
// @version        0.2.0
// @description    Draws a ring around L8 portals that have an Ito En Transmuter (+/-) mod installed
// @id             highlight-ito-portals
// @match          https://intel.ingress.com/*
// @match          https://intel-x.ingress.com/*
// @icon           https://github.com/2-god/L8-ITO-highlighter/raw/main/ito.svg
// @grant          none
// ==/UserScript==

/* global L -- eslint */

function wrapper(plugin_info) {
  // ensure plugin framework is there, even if iitc is not yet loaded
  if (typeof window.plugin !== 'function') window.plugin = function () {};

  const HIGHLIGHTER_NAME = 'L8 ITO mods';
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

  const COLORS = {
    both: '#ff00ff',
    minus: '#00e5ff',
    plus: '#ff00aa',
  };

  const self = {};
  window.plugin.highlightItoPortals = self;

  self.active = false;
  self.queue = [];
  self.pending = null;
  self.pendingTimer = null;
  self.nextTimer = null;
  self.failed = new Map(); // guid -> time of failure
  self.rings = new Map(); // guid -> L.CircleMarker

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
    if (!self.active || !window.map._loaded || window.map.getZoom() < MIN_ZOOM) return;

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
    if (!guid) return;

    self.pending = guid;

    const finish = (success) => {
      if (self.pending !== guid) return; // already timed out
      clearTimeout(self.pendingTimer);
      self.pendingTimer = null;
      self.pending = null;
      if (success) self.failed.delete(guid);
      else self.failed.set(guid, Date.now());
      self.processNext(self.randomDelay());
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
const script = document.createElement('script');
const info = {};
if (typeof GM_info !== 'undefined' && GM_info && GM_info.script) {
  info.script = { version: GM_info.script.version, name: GM_info.script.name, description: GM_info.script.description };
}
script.appendChild(document.createTextNode('(' + wrapper + ')(' + JSON.stringify(info) + ');'));
(document.body || document.head || document.documentElement).appendChild(script);
