'use strict';
/**
 * 点位合法性判定 + 任务文案生成。
 *
 * 做法：直接取高德矢量瓦片，按像素颜色判断这个坐标是水面、绿地还是道路/街区。
 * 不依赖任何需要 key 的地理接口，也不需要联网服务常驻（瓦片有缓存）。
 */
const zlib = require('zlib');
let PNG = null;
try { PNG = require('pngjs').PNG; } catch (e) { PNG = null; }

const TILE_Z = 17;                 // 约 1.2 米/像素
const TILE_URLS = [
  'https://webrd01.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}',
  'https://webrd02.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}',
  'https://webrd03.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}',
];

const tileCache = new Map();   // "z/x/y" -> {at, png|buf|null}
const clsCache = new Map();    // "lat,lng" -> {at, kind, ratios}
const TILE_TTL = 6 * 3600 * 1000;
const CLS_TTL = 2 * 3600 * 1000;

/* ---------------------------------------------------- 坐标纠偏 WGS84 -> GCJ02 */

function outOfChina(lat, lng) {
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
}
const PI = Math.PI;
const A = 6378245.0;
const EE = 0.00669342162296594323;

function transformLat(x, y) {
  let r = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  r += (20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2 / 3;
  r += (20 * Math.sin(y * PI) + 40 * Math.sin(y / 3 * PI)) * 2 / 3;
  r += (160 * Math.sin(y / 12 * PI) + 320 * Math.sin(y * PI / 30)) * 2 / 3;
  return r;
}
function transformLng(x, y) {
  let r = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  r += (20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2 / 3;
  r += (20 * Math.sin(x * PI) + 40 * Math.sin(x / 3 * PI)) * 2 / 3;
  r += (150 * Math.sin(x / 12 * PI) + 300 * Math.sin(x / 30 * PI)) * 2 / 3;
  return r;
}
function wgs84ToGcj02(lat, lng) {
  if (outOfChina(lat, lng)) return { lat, lng };
  let dLat = transformLat(lng - 105.0, lat - 35.0);
  let dLng = transformLng(lng - 105.0, lat - 35.0);
  const radLat = lat / 180.0 * PI;
  let magic = Math.sin(radLat);
  magic = 1 - EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / ((A * (1 - EE)) / (magic * sqrtMagic) * PI);
  dLng = (dLng * 180.0) / (A / sqrtMagic * Math.cos(radLat) * PI);
  return { lat: lat + dLat, lng: lng + dLng };
}

/* ---------------------------------------------------------- 瓦片与像素 */

function tileOf(lat, lng, z) {
  const n = Math.pow(2, z);
  const x = Math.floor((lng + 180) / 360 * n);
  const rad = lat * PI / 180;
  const y = Math.floor((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / PI) / 2 * n);
  return { x, y };
}

async function getTile(x, y, z) {
  const key = `${z}/${x}/${y}`;
  const hit = tileCache.get(key);
  if (hit && Date.now() - hit.at < TILE_TTL) return hit.png;

  for (const tpl of TILE_URLS) {
    const url = tpl.replace('{x}', x).replace('{y}', y).replace('{z}', z);
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50) continue;
      let png = null;
      if (PNG) png = PNG.sync.read(buf);
      tileCache.set(key, { at: Date.now(), png });
      if (tileCache.size > 400) tileCache.delete(tileCache.keys().next().value);
      return png;
    } catch (e) { /* 换下一个域名 */ }
  }
  tileCache.set(key, { at: Date.now(), png: null });
  return null;
}

function pixelKind(n) {
  if (n > 200) return 'blank';
  if (n > 150) return 'road';
  if (n > 110) return 'green';
  if (n > 60) return 'peak';
  return 'other';
}

function classifyPixel(r, g, b) {
  // 高德矢量瓦片：水体偏蓝，绿地偏绿，主干道黄/橙，普通道路与建筑近白
  // 水体：偏蓝且 g 明显高于 r（高德水体色约 220,234,240 / 101,167,203）
  if (b >= g && g > r && (b - r) >= 12 && b >= 150) return 'water';
  if (g > 120 && g > r + 10 && g > b + 6) return 'green';
  if (r > 225 && g > 195 && b < 200 && r - b > 22) return 'road';
  if (r > 235 && g > 235 && b > 235) return 'blank';
  return 'other';
}

/** 判断一个点周围的场景类型 */
async function classify(lat, lng) {
  const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
  const hit = clsCache.get(key);
  if (hit && Date.now() - hit.at < CLS_TTL) return hit;

  const gcj = wgs84ToGcj02(lat, lng);
  const t = tileOf(gcj.lat, gcj.lng, TILE_Z);
  const png = await getTile(t.x, t.y, TILE_Z);

  const result = { at: Date.now(), kind: 'unknown', ratios: {}, ok: false };
  if (png && png.data) {
    const n = Math.pow(2, TILE_Z);
    const fx = ((gcj.lng + 180) / 360 * n - t.x) * 256;
    const rad = gcj.lat * PI / 180;
    const fy = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / PI) / 2 * n - t.y) * 256;
    const px = Math.round(fx), py = Math.round(fy);
    const counts = { water: 0, green: 0, road: 0, blank: 0, other: 0 };
    let total = 0;
    for (let dy = -3; dy <= 3; dy++) {
      for (let dx = -3; dx <= 3; dx++) {
        const x = Math.min(255, Math.max(0, px + dx));
        const y = Math.min(255, Math.max(0, py + dy));
        const i = (y * png.width + x) * 4;
        if (i + 2 >= png.data.length) continue;
        counts[classifyPixel(png.data[i], png.data[i + 1], png.data[i + 2])]++;
        total++;
      }
    }
    if (total > 0) {
      for (const k of Object.keys(counts)) counts[k] = +(counts[k] / total).toFixed(2);
      result.ratios = counts;
      result.ok = true;
      if (counts.water >= 0.30) result.kind = 'water';
      else if (counts.road >= 0.35) result.kind = 'road';
      else if (counts.green >= 0.40) result.kind = 'green';
      else if (counts.blank >= 0.50) result.kind = 'urban';
      else result.kind = 'other';
    }
  }
  clsCache.set(key, result);
  if (clsCache.size > 2000) clsCache.delete(clsCache.keys().next().value);
  return result;
}

/* ---------------------------------------------------------- 任务文案 */

const TEMPLATES = {
  green: [
    '找一处有树荫的地方，拍一张 3 人的合影（要能看清背景植物）',
    '捡一片落叶或小石头，摆在显眼处拍一张照片',
    '拍一张能看到大片绿植的照片，人也要入镜',
    '在草地上比一个手势，拍下来',
  ],
  road: [
    '站到人行道上，拍一张能看清路牌或路口标志的照片',
    '拍一张带红绿灯或斑马线的照片（注意别站到车道里）',
    '拍下一辆经过的公交车或出租车的车头',
  ],
  urban: [
    '找到最近的便利店或小卖部，拍下门头招牌',
    '拍一张带「超市」「便利」或「药」字的招牌',
    '找一辆共享单车，拍下车身上的编号',
    '拍一张带「红」字的招牌或广告牌',
    '和同伴一起，在一家店门口拍合照（门头要入镜）',
  ],
  other: [
    '拍一张能看到天空的照片',
    '和同伴比一个手势合影，背景要有建筑',
    '拍一张你自己影子清晰的照片',
  ],
};

function makeTask(kind) {
  const pool = TEMPLATES[kind] || TEMPLATES.other;
  const title = pool[Math.floor(Math.random() * pool.length)];
  const label = { green: '绿地任务', road: '街景任务', urban: '街区任务', other: '自由任务' }[kind] || '自由任务';
  return { title, label, kind };
}

module.exports = { classify, makeTask, wgs84ToGcj02, TILE_Z };
