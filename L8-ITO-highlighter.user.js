// ==UserScript==
// @author       2god
// @name         L8 ITO Portal Highlighter
// @category     Highlighter
// @namespace    https://iitc.app/
// @updateURL    https://github.com/2-god/L8-ITO-highlighter/raw/main/L8-ITO-highlighter.user.js
// @downloadURL  https://github.com/2-god/L8-ITO-highlighter/raw/main/L8-ITO-highlighter.user.js
// @version      0.0.3
// @description  Highlights L8 portals containing an ITO mod
// @id           highlight-ito-portals
// @match        https://intel.ingress.com/*
// @match        https://intel-x.ingress.com/*
// @icon         https://github.com/2-god/L8-ITO-highlighter/raw/main/ito.svg
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  function setup() {
    if (window.plugin.itoMinusL8) return;

    const self = {};
    window.plugin.itoMinusL8 = self;

    self.enabled = true;
    self.delay = 1500;
    self.queue = [];
    self.queued = new Set();
    self.checked = new Set();
    self.matches = new Map();
    self.pending = null;

    self.layer = new L.LayerGroup().addTo(map);

    window.addLayerGroup(
      'ITO +/- L8 portals',
      self.layer,
      true
    );

    self.isL8 = function (portal) {
      return portal &&
        portal.options &&
        Number(portal.options.level) === 8;
    };

    self.check = function (guid, details) {
      const portal = window.portals[guid];
      self.checked.add(guid);

      if (!self.isL8(portal)) return;

      const mods = details && details.mods || [];

      const hasMinus = mods.some(mod =>
        mod && mod.name === 'Ito En Transmuter (-)'
      );

      const hasPlus = mods.some(mod =>
        mod && mod.name === 'Ito En Transmuter (+)'
      );

      if (!hasMinus && !hasPlus) return;

      const color = hasMinus && hasPlus
        ? '#ff00ff'
        : hasMinus
          ? '#00e5ff'
          : '#ff00aa';

      if (self.matches.has(guid)) {
        self.layer.removeLayer(self.matches.get(guid));
      }

      const marker = L.circleMarker(portal.getLatLng(), {
        radius: 19,
        color: color,
        weight: 4,
        fill: false,
        interactive: false
      });

      self.matches.set(guid, marker);
      marker.addTo(self.layer);
    };

    self.enqueue = function (guid) {
      if (!self.enabled ||
          !guid ||
          self.checked.has(guid) ||
          self.queued.has(guid)) return;

      const portal = window.portals[guid];
      if (!self.isL8(portal)) return;

      self.queue.push(guid);
      self.queued.add(guid);
      self.process();
    };

    self.process = function () {
      if (!self.enabled ||
          self.pending ||
          !self.queue.length) return;

      const guid = self.queue.shift();
      self.pending = guid;

      portalDetail.request(guid);
    };

    self.onDetails = function (data) {
      if (!data || !data.guid || !data.details) return;

      self.check(data.guid, data.details);

      if (self.pending === data.guid) {
        self.pending = null;
        self.queued.delete(data.guid);
      }

      if (self.queue.length) {
        setTimeout(self.process, self.delay);
      }
    };

    self.scan = function () {
      if (!self.enabled) return;

      const bounds = map.getBounds();

      Object.keys(portals).forEach(guid => {
        const portal = portals[guid];

        if (self.isL8(portal) &&
            bounds.contains(portal.getLatLng())) {
          self.enqueue(guid);
        }
      });
    };

    self.toggle = function () {
      self.enabled = !self.enabled;

      if (self.enabled) {
        self.scan();
      } else {
        self.layer.clearLayers();
        self.matches.clear();
        self.queue = [];
        self.queued.clear();
        self.checked.clear();
        self.pending = null;
      }

      this.textContent =
        'ITO +/- L8: ' + (self.enabled ? 'ON' : 'OFF');
    };

    const link = document.createElement('a');
    link.href = '#';
    link.textContent = 'ITO +/- L8: ON';

    link.addEventListener('click', function (e) {
      e.preventDefault();
      self.toggle.call(this);
    });

    const item = document.createElement('li');
    item.appendChild(link);
    document.querySelector('#toolbox').appendChild(item);

    window.addHook('portalDetailLoaded', self.onDetails);

    map.on('moveend', self.scan);
    self.scan();

    console.log('[ITO +/- L8] Loaded');
  }

  if (window.iitcLoaded) {
    setup();
  } else {
    window.addHook('iitcLoaded', setup);
  }
})();
