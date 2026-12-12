'use strict';
/**
 * 地图层：Leaflet + 高德/OSM 双底图 + 坐标纠偏 + 无瓦片时的雷达视图
 * 说明：GPS 拿到的是 WGS84，高德瓦片是 GCJ02，必须转换后再画，否则位置会偏移几百米。
 */
const MapView = (() => {
  const PI = Math.PI;
  const A = 6378245.0;
  const EE = 0.00669342162296594323;

  function outOfChina(lat, lng) {
    return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
  }
  function tLat(x, y) {
    let r = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
    r += ((20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2) / 3;
    r += ((20 * Math.sin(y * PI) + 40 * Math.sin((y / 3) * PI)) * 2) / 3;
    r += ((160 * Math.sin((y / 12) * PI) + 320 * Math.sin((y * PI) / 30)) * 2) / 3;
    return r;
  }
  function tLng(x, y) {
    let r = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
    r += ((20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2) / 3;
    r += ((20 * Math.sin(x * PI) + 40 * Math.sin((x / 3) * PI)) * 2) / 3;
    r += ((150 * Math.sin((x / 12) * PI) + 300 * Math.sin((x / 30) * PI)) * 2) / 3;
    return r;
  }
  /** WGS84 -> GCJ02 */
  function toGcj(lat, lng) {
    if (outOfChina(lat, lng)) return { lat, lng };
    let dLat = tLat(lng - 105, lat - 35);
    let dLng = tLng(lng - 105, lat - 35);
    const radLat = (lat / 180) * PI;
    let magic = Math.sin(radLat);
    magic = 1 - EE * magic * magic;
    const sqrtMagic = Math.sqrt(magic);
    dLat = (dLat * 180) / (((A * (1 - EE)) / (magic * sqrtMagic)) * PI);
    dLng = (dLng * 180) / ((A / sqrtMagic) * Math.cos(radLat) * PI);
    return { lat: lat + dLat, lng: lng + dLng };
  }

  const SOURCES = {
    gaode: {
      name: '高德',
      url: 'https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}',
      subdomains: ['1', '2', '3', '4'],
      maxZoom: 18,
      needGcj: true,
      attribution: '© 高德地图',
    },
    osm: {
      name: 'OSM',
      url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
      subdomains: [],
      maxZoom: 19,
      needGcj: false,
      attribution: '© OpenStreetMap',
    },
  };

  let map = null;
  let layer = null;
  let source = localStorage.getItem('hs_mapsource') || 'gaode';
  let failCount = 0;
  let degraded = false;
  let followSelf = true;

  const markers = new Map();   // id -> { marker, kind, sig }
  let selfMarker = null;
  let taskMarkers = new Map();
  let selfAccCircle = null;
  let selfCircle = null;
  let areaCircle = null;
  let lastCenter = null;

  function display(lat, lng) {
    if (lat == null || lng == null) return null;
    return SOURCES[source].needGcj ? toGcj(lat, lng) : { lat, lng };
  }

  function init(elId) {
    if (map) { map.invalidateSize(); return map; }
    map = L.map(elId, {
      zoomControl: false,
      attributionControl: true,
      preferCanvas: true,
      tap: false,
    }).setView([31.2304, 121.4737], 17);

    L.control.zoom({ position: 'bottomright' }).addTo(map);
    setSource(source, true);

    map.on('dragstart', () => { followSelf = false; });
    map.on('zoomstart', () => { followSelf = false; });
    return map;
  }

  function setSource(name, silent) {
    source = SOURCES[name] ? name : 'gaode';
    localStorage.setItem('hs_mapsource', source);
    if (!map) return;
    if (layer) map.removeLayer(layer);
    failCount = 0;
    degraded = false;
    document.getElementById('radar-fallback')?.classList.add('hidden');

    layer = L.tileLayer(SOURCES[source].url, {
      subdomains: SOURCES[source].subdomains,
      maxZoom: SOURCES[source].maxZoom,
      attribution: SOURCES[source].attribution,
      detectRetina: false,
    });
    layer.on('tileerror', () => {
      failCount += 1;
      if (failCount > 8 && !degraded) {
        degraded = true;
        document.getElementById('radar-fallback')?.classList.remove('hidden');
      }
    });
    let loadedOnce = false;
    layer.on('tileload', () => {
      loadedOnce = true;
      if (!degraded) failCount = Math.max(0, failCount - 1);
    });
    layer.addTo(map);
    // 8 秒还没成功加载任何瓦片 → 认为底图不可用，切雷达视图
    setTimeout(() => {
      if (!loadedOnce && !degraded) {
        degraded = true;
        document.getElementById('radar-fallback')?.classList.remove('hidden');
        failCount = 99;
      }
    }, 8000);
  }

  function el(html, cls) {
    const d = document.createElement('div');
    d.className = cls || '';
    d.innerHTML = html;
    return d;
  }

  function iconFor(p) {
    const isIt = p.role === 'it';
    const accText = p.acc && p.acc > 0 && p.acc <= 300 && !p.isSelf
      ? `<span class="acc">±${Math.round(p.acc)}m</span>` : '';
    const weak = p.accMedian != null && p.accMedian > 20 && !p.isSelf;
    const rankTag = p.qualityRank === 1 && p.accMedian != null ? '<span class="rank">🎯</span>' : '';
    const cls = `disc${isIt ? ' it' : ''}${p.caught ? ' caught' : ''}${weak ? ' weak' : ''}`;
    const face = isIt ? '👹' : p.caught ? '💀' : '🐱';
    return L.divIcon({
      className: 'player-marker',
      html: `<div class="pmarker"><div class="${cls}">${face}</div><div class="nm">${rankTag}${escapeHtml(p.name)}${accText}</div></div>`,
      iconSize: [64, 48],
      iconAnchor: [32, 22],
    });
  }

  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /** 主更新入口 */
  function update(state) {
    if (!map) return;
    const me = state.players.find((p) => p.isSelf);
    const cfg = state.config || {};

    // 自己
    if (me && me.lat != null) {
      const d = display(me.lat, me.lng);
      if (!selfMarker) {
        selfMarker = L.marker([d.lat, d.lng], {
          icon: L.divIcon({ className: 'self-marker', html: '<div class="self-pulse"></div>', iconSize: [18, 18], iconAnchor: [9, 9] }),
          zIndexOffset: 1000,
        }).addTo(map);
      } else {
        selfMarker.setLatLng([d.lat, d.lng]);
      }
      lastCenter = d;

      // 定位精度圈：圈越大说明越不准，抓捕越容易失败
      const acc = me.acc;
      if (acc && acc > 0 && acc <= 300) {
        const color = acc <= 10 ? '#22e3a1' : acc <= 20 ? '#fbbf24' : '#f87171';
        if (!selfAccCircle) {
          selfAccCircle = L.circle([d.lat, d.lng], {
            radius: acc, color, weight: 1, opacity: 0.6, fillColor: color, fillOpacity: 0.1,
            interactive: false,
          }).addTo(map);
        } else {
          selfAccCircle.setLatLng([d.lat, d.lng]).setRadius(acc);
          selfAccCircle.setStyle({ color, fillColor: color });
        }
      } else if (selfAccCircle) {
        map.removeLayer(selfAccCircle);
        selfAccCircle = null;
      }

      // 活动范围圈
      if (cfg.areaRadius > 0 && state.seed) {
        const ds = display(state.seed.lat, state.seed.lng);
        if (!areaCircle) {
          areaCircle = L.circle([ds.lat, ds.lng], {
            radius: cfg.areaRadius,
            color: '#22e3a1', weight: 1, opacity: 0.5, fillColor: '#22e3a1', fillOpacity: 0.04,
            interactive: false,
          }).addTo(map);
        } else {
          areaCircle.setLatLng([ds.lat, ds.lng]).setRadius(cfg.areaRadius);
        }
      } else if (areaCircle) {
        map.removeLayer(areaCircle);
        areaCircle = null;
      }

      // 首次定位或用户没手动拖动时保持跟随
      if ((followSelf || !lastCenter) && !degraded) {
        const z = Math.max(map.getZoom(), 17);
        map.setView([d.lat, d.lng], z, { animate: false });
      }
    }

    // 其他玩家
    for (const p of state.players) {
      if (p.isSelf) continue;
      const mk = markers.get(p.id);
      const sig = `${p.lat},${p.lng},${p.role},${p.caught},${p.name},${p.acc},${p.accMedian},${p.qualityRank}`;
      if (p.lat == null || p.lng == null) {
        if (mk) { map.removeLayer(mk.marker); markers.delete(p.id); }
        continue;
      }
      const d = display(p.lat, p.lng);
      if (!mk) {
        const marker = L.marker([d.lat, d.lng], { icon: iconFor(p), zIndexOffset: p.role === 'it' ? 900 : 500 }).addTo(map);
        markers.set(p.id, { marker, kind: 'player', sig });
      } else if (mk.sig !== sig) {
        mk.marker.setLatLng([d.lat, d.lng]);
        mk.marker.setIcon(iconFor(p));
        mk.sig = sig;
      }
    }
    // 清理消失的玩家
    for (const [id, mk] of markers) {
      if (!state.players.some((p) => p.id === id)) {
        map.removeLayer(mk.marker);
        markers.delete(id);
      }
    }

    // 任务点
    const tasks = state.taskPoints || [];
    for (const t of tasks) {
      const mk = taskMarkers.get(t.id);
      const done = t.doneBy && t.doneBy.includes(state.players.find((p) => p.isSelf)?.id);
      const sig = `${done},${t.lat},${t.lng},${t.title || ''},${t.id}`;
      const popup = `<div style="max-width:210px;font-size:13px;line-height:1.5"><b>${escapeHtml(t.id)}</b> ${escapeHtml(t.label || '任务点')}<br>${escapeHtml(t.title || '任务生成中…')}</div>`;
      const d = display(t.lat, t.lng);
      if (!mk) {
        const marker = L.marker([d.lat, d.lng], {
          icon: L.divIcon({
            className: 'task-marker',
            html: `<div class="tmarker ${done ? 'done' : ''}"><div class="flag">${done ? '✓' : '🎯'}</div><div class="tid">${escapeHtml(t.id)}</div></div>`,
            iconSize: [26, 40], iconAnchor: [13, 13],
          }),
          zIndexOffset: 300,
        }).addTo(map);
        marker.bindPopup(popup, { closeButton: false, offset: [0, -6] });
        taskMarkers.set(t.id, { marker, sig });
      } else if (mk.sig !== sig) {
        mk.marker.setLatLng([d.lat, d.lng]);
        mk.marker.setIcon(L.divIcon({
          className: 'task-marker',
          html: `<div class="tmarker ${done ? 'done' : ''}"><div class="flag">${done ? '✓' : '🎯'}</div><div class="tid">${escapeHtml(t.id)}</div></div>`,
          iconSize: [26, 40], iconAnchor: [13, 13],
        }));
        mk.marker.setPopupContent(popup);
        mk.sig = sig;
      }
    }
    for (const [id, mk] of taskMarkers) {
      if (!tasks.some((t) => t.id === id)) {
        map.removeLayer(mk.marker);
        taskMarkers.delete(id);
      }
    }

    updateRadar(state, me);
  }

  /** 无底图时的雷达视图 */
  function updateRadar(state, me) {
    const box = document.getElementById('radar-blips');
    if (!box || box.classList.contains('hidden') && !degraded) return;
    if (!me || me.lat == null) return;
    const R = 0.36 * Math.min(window.innerWidth, window.innerHeight);
    const scale = R / Math.max(200, (state.config.areaRadius || 800) * 0.8);
    box.innerHTML = '';
    box.classList.add('radar-ready');
    for (const p of state.players) {
      if (p.isSelf || p.lat == null) continue;
      const dx = (p.lng - me.lng) * 111320 * Math.cos((me.lat * PI) / 180) * scale;
      const dy = -(p.lat - me.lat) * 111320 * scale;
      if (Math.abs(dx) > R || Math.abs(dy) > R) continue;
      const b = document.createElement('div');
      b.className = 'blip' + (p.role === 'it' ? ' it' : '');
      b.style.left = `calc(50% + ${dx}px)`;
      b.style.top = `calc(50% + ${dy}px)`;
      box.appendChild(b);
    }
  }

  function centerOnSelf() {
    followSelf = true;
    if (lastCenter && map) map.setView([lastCenter.lat, lastCenter.lng], Math.max(map.getZoom(), 17), { animate: true });
  }

  function invalidate() {
    if (map) setTimeout(() => map.invalidateSize(), 120);
  }

  window.addEventListener('resize', invalidate);
  window.addEventListener('orientationchange', () => setTimeout(invalidate, 300));

  return {
    init, update, setSource, centerOnSelf, invalidate, display,
    get source() { return source; },
    get degraded() { return degraded; },
  };
})();
