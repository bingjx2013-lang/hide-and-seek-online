'use strict';
/**
 * 躲猫猫 · 服务端
 * 同时提供：静态页面（web/）+ WebSocket 实时联机
 * 启动：node server.js        → http://0.0.0.0:8080
 *      TLS=1 node server.js   → https://0.0.0.0:8443（自签证书，手机浏览器可用定位）
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const QRCode = require('qrcode');
const { WebSocketServer } = require('ws');
const { GameManager, haversine } = require('./game');
const SEC = require('./security');

// 兼容两种目录结构：本地 server/ 用 ../web，云端根目录用 ./web
const WEB_DIR = fs.existsSync(path.join(__dirname, 'web'))
  ? path.join(__dirname, 'web')
  : path.join(__dirname, '..', 'web');
const WEB_VERSION = 'v10.1-ui-sec';
const PORT = Number(process.env.PORT || 8080);
// 兜底：某些云平台构建时漏掉 web/ 目录，此时从 CDN 直接拉取静态文件
const REMOTE_SOURCES = [
  'https://cdn.jsdelivr.net/gh/bingjx2013-lang/hide-and-seek-online@main/web',
  'https://raw.githubusercontent.com/bingjx2013-lang/hide-and-seek-online/main/web',
];
const remoteCache = new Map();
const TLS_PORT = Number(process.env.TLS_PORT || 8443);
const USE_TLS = process.env.TLS === '1';
const CERT_DIR = path.join(__dirname, 'certs');

/* ---------------------------------------------------------- 静态文件服务 */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function lanIps() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) out.push({ name, ip: a.address });
    }
  }
  return out;
}

async function serveRemote(res, rel) {
  try {
    let hit = remoteCache.get(rel);
    if (!hit) {
      for (const base of REMOTE_SOURCES) {
        try {
          const r = await fetch(base + rel, { signal: AbortSignal.timeout(8000) });
          if (r.ok) {
            hit = Buffer.from(await r.arrayBuffer());
            remoteCache.set(rel, hit);
            break;
          }
        } catch (e) { /* 换下一个源 */ }
      }
      if (!hit) return false;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(rel).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'public, max-age=120',
    });
    res.end(hit);
    return true;
  } catch (e) {
    return false;
  }
}

function sendFile(res, filePath) {
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      // PWA 与子路径安全
      'Service-Worker-Allowed': '/',
    });
    res.end(buf);
  });
}

const apiLimit = SEC.makeRateLimit(240, 60 * 1000); // 每 IP 每分钟最多 240 次 API 请求

function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = decodeURIComponent(url.pathname);

  SEC.secHeaders(res);
  if (pathname.startsWith('/api/') && !apiLimit(SEC.ipOf(req))) {
    res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': '30' });
    res.end(JSON.stringify({ ok: false, error: '请求过于频繁，请稍后再试' }));
    return;
  }

  // 让手机知道该访问哪个地址（局域网 IP）
  if (pathname === '/api/info') {
    const ips = lanIps();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ips, http: PORT, https: USE_TLS ? TLS_PORT : null }));
    return;
  }

  // 生成邀请二维码：/qr?data=<url>
  if (pathname === '/qr') {
    const data = (url.searchParams.get('data') || '').slice(0, 300);
    if (!/^https?:\/\//.test(data)) {
      res.writeHead(400);
      res.end('bad data');
      return;
    }
    QRCode.toBuffer(data, { width: 560, margin: 1, color: { dark: '#0b1020', light: '#ffffff' } })
      .then((buf) => {
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
        res.end(buf);
      })
      .catch(() => { res.writeHead(500); res.end('qr error'); });
    return;
  }

  if (pathname === '/api/selfcheck') {
    if (!SEC.adminOk(req)) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('404'); return; }
    const idx = path.join(WEB_DIR, 'index.html');
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({
      version: WEB_VERSION,
      node: process.version,
      cwd: process.cwd(),
      webDir: WEB_DIR,
      webExists: fs.existsSync(WEB_DIR),
      indexExists: fs.existsSync(idx),
      remoteSources: REMOTE_SOURCES,
    }));
    return;
  }

  if (pathname === '/api/worlddiag') {
    if (!SEC.adminOk(req)) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('404'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(game.worldDiag()));
    return;
  }

  if (pathname === '/api/version') {
    let apk = null;
    try {
      apk = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'apk.json'), 'utf8'));
    } catch (e) { apk = null; }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({ web: WEB_VERSION, apk, now: Date.now() }));
    return;
  }

  // 安卓安装包下载（应用内更新用）
  if (pathname === '/download/hide-and-seek.apk') {
    const f = path.join(__dirname, 'public', 'hide-and-seek.apk');
    if (!fs.existsSync(f)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('APK 还没上传到服务器');
      return;
    }
    const st = fs.statSync(f);
    res.writeHead(200, {
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Length': st.size,
      'Content-Disposition': 'attachment; filename="hide-and-seek.apk"',
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(f).pipe(res);
    return;
  }

  if (pathname === '/api/health') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({ ok: true, rooms: game ? game.rooms.size : 0, now: Date.now() }));
    return;
  }

  if (pathname === '/api/history') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(game ? game.history.slice(0, 20) : []));
    return;
  }

  // 房间是否存在（客户端加入前快速校验）
  if (pathname.startsWith('/api/room/')) {
    const code = pathname.split('/').pop();
    const room = game ? game.getRoom(code) : null;
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify(
        room
          ? {
              ok: true,
              code: room.code,
              phase: room.phase,
              players: room.players.size,
              max: 12,
            }
          : { ok: false, error: '房间不存在或已关闭' }
      )
    );
    return;
  }

  let rel = pathname === '/' ? '/index.html' : pathname;
  if (rel.includes('..')) {
    res.writeHead(400);
    res.end('bad path');
    return;
  }
  const filePath = path.join(WEB_DIR, rel);
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      // 本机没有这个文件：先试 CDN 兜底，失败再走 SPA 兜底
      serveRemote(res, rel).then((ok) => {
        if (!ok) sendFile(res, path.join(WEB_DIR, 'index.html'));
      });
      return;
    }
    sendFile(res, filePath);
  });
}

const server = USE_TLS
  ? https.createServer(
      {
        key: fs.readFileSync(path.join(CERT_DIR, 'key.pem')),
        cert: fs.readFileSync(path.join(CERT_DIR, 'cert.pem')),
      },
      handler
    )
  : http.createServer(handler);

/* ------------------------------------------------------------ WS 联机层 */

const wss = new WebSocketServer({
  server,
  path: '/ws',
  maxPayload: 16 * 1024, // 一帧最多 16KB，堵住超大载荷打爆内存
  verifyClient: (info) => SEC.originOk(info.req), // 任意网站不能借用户浏览器连进来
});

/** playerId -> { ws, roomCode, id, name } */
const conns = new Map();
/** roomCode -> Set<playerId> */
const roomConns = new Map();

let game;
const flushPending = new Set();
let flushTimer = null;

function broadcastRoom(room) {
  flushPending.add(room.code);
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    for (const code of flushPending) {
      flushPending.delete(code);
      const r = game.getRoom(code);
      if (!r) continue;
      for (const [pid, c] of conns) {
        if (c.roomCode !== code || c.ws.readyState !== 1) continue;
        const state = game.stateFor(r, pid);
        send(c.ws, { t: 'state', state });
      }
    }
  }, 400);
}

game = new GameManager(broadcastRoom);

function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function err(ws, msg) {
  send(ws, { t: 'error', msg });
}

function joinRoom(ws, conn, msg) {
  const code = String(msg.code || '').trim();
  const room = game.getRoom(code);
  if (!room) return err(ws, '房间不存在，请确认房间码');
  if (room.phase === 'ended') {
    // 允许加入，房主可重置
  }
  const id = conn.id;

  // 换房间/换街区时先把自己从旧房间清掉，避免留下"幽灵玩家"把人数和榜单虚高
  if (conn.roomCode && conn.roomCode !== code) {
    const oldRoom = game.getRoom(conn.roomCode);
    if (oldRoom && oldRoom.players.has(id)) {
      if (oldRoom.mode === 'world') oldRoom.players.delete(id);
      else game.removePlayer(oldRoom, id);
      broadcastRoom(oldRoom);
    }
    const oldSet = roomConns.get(conn.roomCode);
    if (oldSet) oldSet.delete(id);
  }

  let player = room.players.get(id);

  if (!player) {
    const cap = (room.config && room.config.maxPlayers) || 12;
    // 世界大厅按"在线人数"算，离线残留不该占位
    const used = room.mode === 'world'
      ? [...room.players.values()].filter((p) => p.online).length
      : room.players.size;
    if (used >= cap) return err(ws, `房间已满（上限 ${cap} 人，房主可在设置里调）`);
    player = room.addPlayer(id, msg.name);
    if (room.mode === 'world') game.worldEnter(room, player);
  } else {
    player.online = true;
    player.name = (msg.name || player.name).slice(0, 12);
  }

  conn.roomCode = code;
  if (!roomConns.has(code)) roomConns.set(code, new Set());
  roomConns.get(code).add(id);

  send(ws, { t: 'joined', code, you: { id, name: player.name }, isHost: room.hostId === id });
  broadcastRoom(room);
}

wss.on('connection', (ws, req) => {
  let id = (() => {
    // 优先用客户端带来的稳定 id（放在 query），否则新生成
    const q = new URL(req.url, 'http://x').searchParams.get('pid');
    if (q && /^[a-z0-9]{6,32}$/.test(q)) return q;
    return Math.random().toString(36).slice(2, 10);
  })();
  const ip = SEC.ipHash(req);
  // 同一个 playerId 从另一个 IP 冒出来（冒名顶替他人）→ 直接换新 id，不给顶号的机会
  const exist = conns.get(id);
  if (exist && exist.ip && exist.ip !== ip) {
    id = 'x' + Math.random().toString(36).slice(2, 10);
  }
  const conn = { ws, id, roomCode: null, alive: true, ip, guard: SEC.makeMessageGuard(40, 30) };
  conns.set(id, conn);
  send(ws, { t: 'hello', id, serverNow: Date.now() });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return err(ws, '消息格式错误');
    }
    conn.alive = true;
    if (!conn.guard.allow()) {
      try { ws.send(JSON.stringify({ t: 'error', msg: '操作太频繁，请稍候' })); } catch (e) {}
      try { ws.close(1008, 'rate'); } catch (e) {}
      return;
    }
    const room = conn.roomCode ? game.getRoom(conn.roomCode) : null;

    switch (msg.t) {
      /* ---- 语音：只做信令转发，音频走 WebRTC 点对点 ---- */
      case 'voice': {
        if (!room) return err(ws, '先进入房间才能开麦');
        if (!room.voice) room.voice = new Set();
        if (msg.on) room.voice.add(id);
        else room.voice.delete(id);
        broadcastRoom(room);
        break;
      }

      case 'signal': {
        const target = msg.to && conns.get(msg.to);
        if (!target || !target.ws) return;
        send(target.ws, { t: 'signal', from: id, payload: msg.payload });
        break;
      }

      case 'ping':
        send(ws, { t: 'pong', ts: msg.ts, serverNow: Date.now() });
        break;

      case 'world': {
        // 带街区码：直接进朋友所在的街区；不带就按当前坐标自动分
        const wantCode = String(msg.code || '').trim();
        if (/^W-?\d+_-?\d+_\d+$/.test(wantCode)) {
          const r = game.rooms.get(wantCode) || game.newWorldRoom(wantCode);
          joinRoom(ws, conn, { code: r.code, name: msg.name });
          break;
        }
        const wlat = Number(msg.lat);
        const wlng = Number(msg.lng);
        const wroom = game.worldRoomFor(Number.isFinite(wlat) ? wlat : 0, Number.isFinite(wlng) ? wlng : 0);
        joinRoom(ws, conn, { code: wroom.code, name: msg.name });
        break;
      }

      case 'create': {
        if (conn.roomCode) game.removePlayer(game.getRoom(conn.roomCode), id);
        const room = game.createRoom(id, (msg.name || '房主').slice(0, 12));
        conn.roomCode = room.code;
        if (!roomConns.has(room.code)) roomConns.set(room.code, new Set());
        roomConns.get(room.code).add(id);
        send(ws, { t: 'joined', code: room.code, you: { id, name: msg.name }, isHost: true });
        broadcastRoom(room);
        break;
      }

      case 'join':
        joinRoom(ws, conn, msg);
        break;

      case 'pos': {
        if (!room) return;
        const lat = SEC.clampNum(msg.lat, -90, 90);
        const lng = SEC.clampNum(msg.lng, -180, 180);
        if (lat == null || lng == null) return;
        msg.lat = lat;
        msg.lng = lng;
        if (msg.accuracy != null) {
          const acc = SEC.clampNum(msg.accuracy, 0, 5000);
          msg.accuracy = acc == null ? null : acc;
        }
        msg.name = undefined; // 位置上报不允许携带改名，避免借机改别人看不到的字段
        // 位置每秒最多收 30 条：正常客户端 1-2 秒一条，刷子只会把整房广播打爆
        const nowMs = Date.now();
        if (!conn.posWin || nowMs - conn.posWin > 1000) { conn.posWin = nowMs; conn.posCount = 0; }
        conn.posCount++;
        if (conn.posCount > 30) {
          conn.posDrop = (conn.posDrop || 0) + 1;
          return;
        }
        game.updatePosition(room, id, msg);
        broadcastRoom(room);
        break;
      }

      case 'calib': {
        if (!room) return err(ws, '还没进房间');
        const r = game.startCalib(room, id, msg.seconds);
        if (r.error) err(ws, r.error);
        break;
      }

      case 'start': {
        if (!room) return err(ws, '还没进房间');
        if (room.hostId !== id) return err(ws, '只有房主可以开始游戏');
        const r = game.startGame(room, msg.config, msg.ghostId);
        if (r.error) err(ws, r.error);
        break;
      }

      case 'catch': {
        if (!room) return;
        const r = game.requestCatch(room, id, msg.targetId);
        if (r.error) err(ws, r.error);
        else
          send(ws, {
            t: 'toast',
            text: `已贴到 ${r.request.targetName} 身边（${r.request.distance} 米），等对方确认`,
            kind: 'good',
          });
        break;
      }

      case 'catchConfirm': {
        if (!room) return;
        const r = game.confirmCatch(room, id, msg.requestId, msg.accept !== false);
        if (r.error) err(ws, r.error);
        else if (r.accepted) send(ws, { t: 'toast', text: '已确认被抓，本局继续', kind: 'bad' });
        else send(ws, { t: 'toast', text: '已表示没有被抓' });
        break;
      }

      case 'chat': {
        if (!room) return err(ws, '先进入世界大厅才能发言');
        const r = game.chatPost(room, id, msg.text);
        if (r.error) err(ws, r.error);
        break;
      }

      case 'pick': {
        if (!room) return err(ws, '还没进入房间');
        const r = game.pickSupply(room, id, msg.supplyId);
        if (r.error) err(ws, r.error);
        else send(ws, { t: 'toast', text: r.text, kind: 'good' });
        break;
      }

      case 'gasp': {
        if (!room) return;
        const r = game.useGasp(room, id);
        if (r.error) err(ws, r.error);
        else send(ws, { t: 'toast', text: '屏息生效，雷达上看不到你了', kind: 'good' });
        break;
      }

      case 'task': {
        if (!room) return;
        const r = game.checkTask(room, id, msg.pointId);
        if (r.error) err(ws, r.error);
        else send(ws, { t: 'toast', text: '打卡成功，+50 分', kind: 'good' });
        break;
      }

      case 'retask': {
        if (!room) return err(ws, '还没进房间');
        if (room.hostId !== id) return err(ws, '只有房主可以重排任务点');
        const r = game.reTask(room);
        if (r.error) err(ws, r.error);
        else send(ws, { t: 'toast', text: '任务点已经重新安排，几秒后生效', kind: 'good' });
        break;
      }

      case 'reset': {
        if (!room) return;
        if (room.hostId !== id) return err(ws, '只有房主可以重置');
        game.resetRoom(room);
        break;
      }

      case 'leave':
        if (room) game.removePlayer(room, id);
        conn.roomCode = null;
        break;

      default:
        err(ws, `未知指令 ${msg.t}`);
    }
  });

  ws.on('close', () => {
    const room = conn.roomCode ? game.getRoom(conn.roomCode) : null;
    if (room) {
      const p = room.players.get(id);
      if (p) {
        // 断线不立刻删除，先标记离线，60 秒后由看门狗清理
        p.online = false;
        broadcastRoom(room);
      }
    }
    if (conn.roomCode && roomConns.has(conn.roomCode)) roomConns.get(conn.roomCode).delete(id);
    conns.delete(id);
  });

  ws.on('pong', () => {
    conn.alive = true;
  });
});

/* 抓捕确认超时检查 */
setInterval(() => {
  try {
    game.sweepPending();
  } catch (e) {
    console.warn('[sweep]', e.message);
  }
}, 1000);

/* 心跳 + 离线清理 + 空房间回收 */
setInterval(() => {
  for (const [id, c] of conns) {
    if (c.ws.readyState !== 1) {
      conns.delete(id);
      continue;
    }
    // 手机断网后 TCP 可能半开很久，只发 ping 不收不到 pong 就永远留着这条连接
    if (!c.alive) {
      try { c.ws.terminate(); } catch (e) {}
      conns.delete(id);
      continue;
    }
    c.alive = false;
    try {
      c.ws.ping();
    } catch (e) {
      conns.delete(id);
    }
  }
  for (const [code, room] of game.rooms) {
    for (const p of [...room.players.values()]) {
      if (!roomConns.get(code) || !roomConns.get(code).has(p.id)) {
        if (p.lastSeen && Date.now() - p.lastSeen > 120000) game.removePlayer(room, p.id);
      }
    }
    const hasConn = roomConns.get(code) && roomConns.get(code).size > 0;
    // 世界街区里的今日榜单只存在内存里，太快删掉会让人"刚走开一分钟分就没了"
    const idleLimit = room.mode === 'world' ? 20 * 60 * 1000 : 3 * 60 * 1000;
    if (!hasConn && Date.now() - room.createdAt > idleLimit) {
      if (room.timer) clearTimeout(room.timer);
      game.rooms.delete(code);
      roomConns.delete(code);
    }
  }
}, 30000);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[躲猫猫] HTTP  http://0.0.0.0:${PORT}`);
});

if (USE_TLS && fs.existsSync(path.join(CERT_DIR, 'cert.pem'))) {
  const tls = https.createServer(
    {
      key: fs.readFileSync(path.join(CERT_DIR, 'key.pem')),
      cert: fs.readFileSync(path.join(CERT_DIR, 'cert.pem')),
    },
    handler
  );
  const tlsWss = new WebSocketServer({ server: tls, path: '/ws' });
  // 复用同一套连接处理：把主 wss 的连接逻辑抽出来挂上
  wss._handlers = wss._handlers || wss.listeners('connection');
  tlsWss.on('connection', (ws, req) => {
    for (const fn of wss.listeners('connection')) fn(ws, req);
  });
  tls.listen(TLS_PORT, '0.0.0.0', () => {
    console.log(`[躲猫猫] HTTPS https://0.0.0.0:${TLS_PORT}（手机定位需用这个地址）`);
  });
}
