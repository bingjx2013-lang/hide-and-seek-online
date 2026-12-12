'use strict';
/**
 * 躲猫猫 · 网络安全框架（服务端）
 * 目标不是"上个库"，而是把这条链上真正可被利用的点堵住：
 *   1) HTTP 安全响应头（防点击劫持、MIME 嗅探、外链注入、权限滥用）
 *   2) WebSocket 握手 Origin 白名单（阻止任意网站借用户浏览器连你的服务）
 *   3) 连接级限速 + 帧大小上限（防消息洪泛打爆全场广播）
 *   4) 身份防冒用：同一 playerId 换了来源 IP 就作废重发
 *   5) /api/* 按 IP 限流；诊断类接口必须带 ADMIN_KEY
 *   6) 字段级校验：坐标范围、字符串长度与控制字符
 */
const crypto = require('crypto');

/** 额外的允许来源域名（逗号分隔），一般留空即可：同源与 localhost 已默认放行 */
const ALLOW_HOSTS = (process.env.ALLOW_HOSTS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

const ADMIN_KEY = process.env.ADMIN_KEY || '';

function ipOf(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || (req.socket && req.socket.remoteAddress) || 'unknown';
}

function ipHash(req) {
  return crypto.createHash('sha1').update(ipOf(req)).digest('hex').slice(0, 12);
}

/** 给每个响应挂安全头（CSP 允许本地脚本与内联样式，但禁止外部脚本执行） */
function secHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer-when-downgrade');
  res.setHeader(
    'Permissions-Policy',
    'geolocation=(self), camera=(self), microphone=(self), bluetooth=(self), accelerometer=(self)'
  );
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "img-src 'self' data: blob: https:",
      "style-src 'self' 'unsafe-inline'",
      "script-src 'self' 'unsafe-inline'",
      "connect-src 'self' ws: wss: https:",
      "media-src 'self' blob:",
      "font-src 'self' data:",
      "frame-ancestors 'self'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; ')
  );
}

/** WebSocket 握手来源校验：无 Origin（原生 App / 命令行）放行，有 Origin 必须同源或白名单 */
function originOk(req) {
  const o = req.headers.origin;
  if (!o) return true;
  try {
    const h = new URL(o).hostname.toLowerCase();
    const self = String(req.headers.host || '').split(':')[0].toLowerCase();
    if (h === self) return true;
    if (h === 'localhost' || h === '127.0.0.1' || h === '0.0.0.0') return true;
    if (ALLOW_HOSTS.includes(h)) return true;
    return false;
  } catch (e) {
    return false;
  }
}

/** 滑动窗口限流器：makeRateLimit(次数, 窗口毫秒)，返回 key => 是否允许 */
function makeRateLimit(limit, winMs) {
  const buckets = new Map();
  return function allow(key) {
    const now = Date.now();
    let b = buckets.get(key);
    if (!b || now - b.t > winMs) {
      b = { t: now, n: 0 };
      buckets.set(key, b);
    }
    b.n += 1;
    if (buckets.size > 8000) buckets.clear(); // 兜底，避免 Map 无限增长
    return b.n <= limit;
  };
}

/** 每连接消息令牌桶：容量 cap，每秒回填 refill */
function makeMessageGuard(cap, refill) {
  let tokens = cap;
  let last = Date.now();
  return {
    allow() {
      const now = Date.now();
      const add = ((now - last) / 1000) * refill;
      if (add > 0) {
        tokens = Math.min(cap, tokens + add);
        last = now;
      }
      if (tokens < 1) return false;
      tokens -= 1;
      return true;
    },
  };
}

function clampNum(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  if (n < min || n > max) return null;
  return n;
}

function cleanStr(v, max) {
  return String(v == null ? '' : v)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max);
}

function adminOk(req) {
  if (!ADMIN_KEY) return false; // 没配密钥就对外关闭，避免目录/内部状态泄露
  try {
    const u = new URL(req.url, 'http://x');
    return u.searchParams.get('key') === ADMIN_KEY;
  } catch (e) {
    return false;
  }
}

module.exports = {
  secHeaders,
  originOk,
  ipOf,
  ipHash,
  makeRateLimit,
  makeMessageGuard,
  clampNum,
  cleanStr,
  adminOk,
};
