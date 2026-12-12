'use strict';
/**
 * 躲猫猫 · 游戏核心逻辑（服务器权威）
 * ------------------------------------------------------------
 * 设计原则：
 * 1. 所有判定（抓捕、打卡、阶段切换、计分）都在服务器完成，客户端只做展示。
 * 2. 位置可见性由服务器按「视角」逐人裁剪：鬼看不到猫的真实坐标（可配雷达强度）。
 * 3. 房间状态全量广播，人数少（<=12），简单可靠不会丢状态。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { classify, makeTask } = require('./geo');

const DATA_DIR = path.join(__dirname, 'data');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
const HISTORY_MAX = 50;

const DEFAULT_CONFIG = {
  hideSeconds: 90,     // 躲藏准备时间（鬼闭眼原地不动）
  seekSeconds: 600,    // 搜寻时间
  catchRadius: 8,      // 抓捕判定半径（米）——必须贴得很近
  catchGrace: 1.6,     // 对方确认瞬间允许的距离放宽倍数（防止确认时跑开）
  minAccuracy: 20,     // 双方定位精度必须优于这个值（米），否则不允许抓捕
  confirmWindowMs: 10000, // 被抓方确认窗口（毫秒）
  taskRadius: 40,      // 任务点打卡半径（米）
  taskCount: 3,        // 初始任务点数量
  extraTaskEvery: 90,  // 搜寻阶段每隔多少秒补 1 个新任务点（0 = 不补），最多补 3 个
  sniffEvery: 60,      // 鬼的「嗅探」周期（秒）：定期给出最近一只猫的方位和模糊距离（0 = 关闭）
  radar: 'fuzzy',      // 鬼的雷达强度：exact 精确 / fuzzy 模糊 / off 关闭
  areaRadius: 1200,    // 活动半径（米），0 表示不限
  allowGhostMove: false, // 躲藏阶段鬼是否允许移动（默认不允许）
  ghostCount: 1,       // 鬼的数量（1~4），猫 = 其余在线玩家
  maxPlayers: 12,      // 房间人数上限（含鬼），2~20
  calibSeconds: 15,    // 集合校准窗口（秒）
  // —— 世界大厅（永久进行，不结算） ——
  worldRoundSec: 300,    // 每轮多少秒换一批鬼（60~1200）
  worldRespawnSec: 45,   // 被抓后多少秒自动回场（20~180）
  worldGraceSec: 10,     // 回场后无敌秒数（5~30）
  worldSectorCap: 60,    // 每个街区人数上限，满了自动开下一个街区
};

const RADAR_REFRESH_MS = { exact: 3000, fuzzy: 12000, off: 60000 };
const FUZZY_METERS = 80; // 模糊模式下坐标偏移幅度

/* ------------------------------------------------------------------ 工具 */

function medianOf(arr) {
  const a = [...arr].filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/** 把经纬度偏移换算成米（用于提示"你的系统偏差约多少米"） */
function offsetMeters(dLat, dLng, atLat) {
  const mLat = 111320;
  const mLng = 111320 * Math.cos(((atLat || 0) * Math.PI) / 180);
  return Math.round(Math.hypot(dLat * mLat, dLng * mLng));
}

function haversine(a, b) {
  if (!a || !b || a.lat == null || b.lat == null) return Infinity;
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

// 以中心点向外随机取一个点（米 → 经纬度近似换算）
/** 从 a 看 b 的八方位中文名 */
function bearingName(a, b) {
  const toRad = Math.PI / 180;
  const f1 = a.lat * toRad, f2 = b.lat * toRad;
  const dl = (b.lng - a.lng) * toRad;
  const y = Math.sin(dl) * Math.cos(f2);
  const x = Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(dl);
  let deg = (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  const names = ['正北', '东北', '正东', '东南', '正南', '西南', '正西', '西北'];
  return names[Math.round(deg / 45) % 8];
}

function offsetPoint(center, meters, bearing) {
  const dLat = (meters * Math.cos(bearing)) / 111320;
  const dLng =
    (meters * Math.sin(bearing)) / (111320 * Math.cos((center.lat * Math.PI) / 180));
  return { lat: +(center.lat + dLat).toFixed(6), lng: +(center.lng + dLng).toFixed(6) };
}

function genCode(existing) {
  for (let i = 0; i < 200; i++) {
    const code = String(Math.floor(1000 + Math.random() * 9000));
    if (!existing.has(code)) return code;
  }
  return String(Date.now()).slice(-5);
}

function uid() {
  return crypto.randomBytes(6).toString('hex');
}

function clampConfig(partial, base) {
  const out = { ...base };
  if (!partial) return out;
  const num = (v, min, max, dflt) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return dflt;
    return Math.max(min, Math.min(max, Math.round(n)));
  };
  if (partial.hideSeconds != null) out.hideSeconds = num(partial.hideSeconds, 15, 600, base.hideSeconds);
  if (partial.seekSeconds != null) out.seekSeconds = num(partial.seekSeconds, 60, 3600, base.seekSeconds);
  if (partial.catchRadius != null) out.catchRadius = num(partial.catchRadius, 3, 30, base.catchRadius);
  if (partial.taskCount != null) out.taskCount = num(partial.taskCount, 0, 8, base.taskCount);
  if (partial.extraTaskEvery != null) out.extraTaskEvery = num(partial.extraTaskEvery, 0, 600, base.extraTaskEvery);
  if (partial.sniffEvery != null) out.sniffEvery = num(partial.sniffEvery, 0, 300, base.sniffEvery);
  if (partial.areaRadius != null) out.areaRadius = num(partial.areaRadius, 0, 20000, base.areaRadius);
  if (partial.radar && ['exact', 'fuzzy', 'off'].includes(partial.radar)) out.radar = partial.radar;
  if (typeof partial.allowGhostMove === 'boolean') out.allowGhostMove = partial.allowGhostMove;
  // —— 可自定义的高级参数 ——
  if (partial.ghostCount != null) out.ghostCount = num(partial.ghostCount, 1, 4, base.ghostCount);
  if (partial.maxPlayers != null) out.maxPlayers = num(partial.maxPlayers, 2, 20, base.maxPlayers);
  if (partial.minAccuracy != null) out.minAccuracy = num(partial.minAccuracy, 5, 60, base.minAccuracy);
  if (partial.confirmWindowMs != null) out.confirmWindowMs = num(partial.confirmWindowMs, 5000, 60000, base.confirmWindowMs);
  if (partial.taskRadius != null) out.taskRadius = num(partial.taskRadius, 10, 100, base.taskRadius);
  if (partial.calibSeconds != null) out.calibSeconds = num(partial.calibSeconds, 8, 30, base.calibSeconds);
  if (partial.worldRoundSec != null) out.worldRoundSec = num(partial.worldRoundSec, 60, 1200, base.worldRoundSec);
  if (partial.worldRespawnSec != null) out.worldRespawnSec = num(partial.worldRespawnSec, 20, 180, base.worldRespawnSec);
  if (partial.worldGraceSec != null) out.worldGraceSec = num(partial.worldGraceSec, 5, 30, base.worldGraceSec);
  if (partial.worldSectorCap != null) out.worldSectorCap = num(partial.worldSectorCap, 10, 200, base.worldSectorCap);
  if (partial.catchGrace != null) {
    const g = Number(partial.catchGrace);
    if (Number.isFinite(g)) out.catchGrace = Math.max(1, Math.min(2.5, Math.round(g * 10) / 10));
  }
  return out;
}

/* --------------------------------------------------------------- 房间对象 */

class Room {
  constructor(code, hostId) {
    this.code = code;
    this.hostId = hostId;
    this.createdAt = Date.now();
    this.phase = 'lobby';           // lobby | hiding | seeking | ended
    this.phaseEndsAt = 0;
    this.timer = null;
    this.taskTimer = null;
    this.config = { ...DEFAULT_CONFIG };
    this.players = new Map();       // id -> player
    this.taskPoints = [];           // { id, lat, lng, doneBy: [playerId] }
    this.events = [];               // 最近事件，用于客户端 toast
    this.seed = null;               // 起始中心点
    this.radarCache = new Map();    // 模糊雷达的缓存坐标（避免每次抖动）
    this.radarAt = 0;
    this.result = null;
    this.pendingCatch = null;       // 等待被抓方确认的抓捕请求
    this.sniffTimer = null;         // 鬼的嗅探定时器
    this.sniff = null;              // 最近一次嗅探结果（只发给鬼）
    this.roundStartedAt = 0;
    // 多设备定位校准：大家一起站着不动，用最准的那台当基准，把各机的系统偏差扣掉
    this.calib = { active: false, startedAt: 0, endsAt: 0, samples: new Map(), result: null };
  }

  touchEvent(kind, text, extra) {
    this.events.push({ kind, text, at: Date.now(), ...(extra || {}) });
    if (this.events.length > 40) this.events.shift();
  }

  addPlayer(id, name) {
    const p = {
      id,
      name: (name || '玩家').slice(0, 12),
      role: 'hider',
      lat: null,
      lng: null,
      acc: null,
      heading: null,
      battery: null,
      lastSeen: 0,
      online: true,
      caught: false,
      caughtAt: 0,
      score: 0,
      survivedMs: 0,
      tasksDone: 0,
      hiddenUntil: 0,       // 屏息结束时间
      hideCooldownUntil: 0, // 屏息冷却结束时间
      joinedAt: Date.now(),
      roundStartedAt: 0,
      accSamples: [],                 // 最近几次定位精度，用于判断"谁最准"
      calibOffset: null,              // { lat, lng } 系统偏差（服务端自动扣除）
      calibAt: 0,
    };
    this.players.set(id, p);
    this.touchEvent('join', `${p.name} 加入了房间`);
    return p;
  }

  aliveHiders() {
    return [...this.players.values()].filter((p) => p.role === 'hider' && !p.caught);
  }

  ghost() {
    return [...this.players.values()].find((p) => p.role === 'it') || null;
  }

  /** 多鬼模式：所有「鬼」 */
  ghosts() {
    return [...this.players.values()].filter((p) => p.role === 'it');
  }
}

/* --------------------------------------------------------------- 游戏管理 */

class GameManager {
  constructor(broadcast) {
    this.rooms = new Map();
    this.broadcast = broadcast; // (room, extra) => void
    this.history = this.loadHistory();
  }

  loadHistory() {
    try {
      const raw = fs.readFileSync(HISTORY_FILE, 'utf8');
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  saveHistory() {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(HISTORY_FILE, JSON.stringify(this.history.slice(0, HISTORY_MAX), null, 2));
    } catch (e) {
      console.warn('[history] 保存失败', e.message);
    }
  }

  createRoom(hostId, name) {
    const code = genCode(this.rooms);
    const room = new Room(code, hostId);
    if (name) room.addPlayer(hostId, name);
    this.rooms.set(code, room);
    return room;
  }

  getRoom(code) {
    return this.rooms.get(String(code || '').trim()) || null;
  }

  /** 世界大厅：按地理网格分街区，人数无限（满了自动开下一区），永久进行不结算 */
  worldRoomFor(lat, lng) {
    const g = 0.013; // 约 1.4 公里一格
    const gx = Math.round((Number(lat) || 0) / g);
    const gy = Math.round((Number(lng) || 0) / g);
    const base = `W${gx}_${gy}`;
    const cap = DEFAULT_CONFIG.worldSectorCap;
    for (let i = 1; i <= 20; i++) {
      const key = `${base}_${i}`;
      const r = this.rooms.get(key);
      if (!r) return this.newWorldRoom(key);
      if (r.mode !== 'world') return this.newWorldRoom(key + 'x');
      const online = [...r.players.values()].filter((p) => p.online).length;
      if (online < cap) return r;
    }
    return this.rooms.get(`${base}_20`) || this.newWorldRoom(`${base}_20`);
  }

  newWorldRoom(key) {
    const r = new Room(key, '__world__');
    r.code = key;
    r.mode = 'world';
    r.isPublic = true;
    r.hostId = '__world__';
    r.phase = 'seeking';
    r.phaseEndsAt = 0;
    r.config.maxPlayers = DEFAULT_CONFIG.worldSectorCap;
    // 户外 20 米精度门槛太苛刻，世界大厅默认放宽到 35 米（私人房仍按房主设置）
    r.config.minAccuracy = 35;
    r.chat = [];        // 世界大厅公共聊天（最近 40 条）
    r.supplies = [];    // 空投补给点
    r.event = null;     // 本轮天象
    this.rooms.set(key, r);
    this.worldEnsureDay(r);
    return r;
  }

  /** 每日 key：按北京时间 0 点刷新 */
  worldDayKey(now) {
    const d = new Date((now || Date.now()) + 8 * 3600 * 1000);
    return d.toISOString().slice(0, 10);
  }

  /** 稳定 hash：同一天同一人拿到同样的悬赏 */
  hashStr(str) {
    let h = 2166136261;
    const t = String(str);
    for (let i = 0; i < t.length; i++) {
      h ^= t.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  /** 每日刷新：榜单清空、每个人的悬赏重算、轮次归零 */
  worldEnsureDay(room) {
    const key = this.worldDayKey();
    if (room.daily && room.daily.key === key) return;
    const now = Date.now();
    room.daily = {
      key,
      round: 0,
      roundStartedAt: now,
      roundEndsAt: now + (room.config.worldRoundSec || 300) * 1000,
      board: new Map(),
      seed: key,
      wanted: null,     // 今日通缉目标（榜首）
      supplyAt: 0,      // 下次空投时间
    };
    for (const p of room.players.values()) {
      p.dailyScore = 0;
      p.catches = 0;
      p.scoreDay = key;
      p.bountyDay = key;
      p.bounty = 100 + (this.hashStr(`${key}|${p.id}`) % 120);
      p.quests = null;          // 每日任务跨天重算
      p.chatAt = 0;
    }
  }

  /** 玩家进入世界大厅：立刻参与当前轮，给当日悬赏和短暂保护 */
  worldEnter(room, p) {
    this.worldEnsureDay(room);
    const now = Date.now();
    p.role = 'hider';
    p.caught = false;
    p.caughtAt = 0;
    p.respawnAt = 0;
    // 只有"跨天"才清零；同一天退出再进来，今日分和悬赏必须保留
    if (p.scoreDay !== room.daily.key) {
      p.scoreDay = room.daily.key;
      p.dailyScore = 0;
      p.catches = 0;
    }
    if (p.bountyDay !== room.daily.key || !p.bounty) {
      p.bountyDay = room.daily.key;
      p.bounty = 100 + (this.hashStr(`${room.daily.key}|${p.id}`) % 120);
    }
    if (room.daily.board) {
      room.daily.board.set(p.id, { id: p.id, name: p.name, score: p.dailyScore || 0 });
    }
    p.graceUntil = now + (room.config.worldGraceSec || 10) * 1000;
    p.roundStartedAt = room.daily.roundStartedAt;
    p.score = 0;
    p.tasksDone = 0;
    p.shieldUntil = 0;
    p.catchStreak = 0;
    p.surviveSince = now;
    p.surviveBonusAt = now;
    p.roundSurviveBonus = 0;
    p.moveAcc = 0;
    p.onlineSec = 0;
    p.actionCount = 0;
    p.prevLat = null;
    p.prevLng = null;
    if (!p.quests) p.quests = this.worldQuests(room, p);
    if (room.daily && !(room.supplies || []).length) room.daily.supplyAt = 0;
  }

  /** 换一批鬼：按当日 seed + 轮次抽，所以每天不同、每轮也不同 */
  worldRotate(room, now) {
    const online = [...room.players.values()].filter((p) => p.online);
    if (online.length < 2) return;   // 一个人没法分鬼和猫
    const round = (room.daily.round || 0) + 1;
    room.daily.round = round;
    room.daily.roundStartedAt = now;
    room.daily.roundEndsAt = now + (room.config.worldRoundSec || 300) * 1000;
    room.pendingCatch = null;
    if (!online.length) return;

    this.worldNewEvent(room, now);
    const extraGhost = room.event && room.event.kind === 'hunt' ? 1 : 0;
    const k = Math.max(1, Math.min(4, Math.ceil(online.length / 6) + extraGhost));
    const ranked = [...online].sort(
      (a, b) => this.hashStr(`${room.daily.seed}|${round}|${a.id}`) - this.hashStr(`${room.daily.seed}|${round}|${b.id}`)
    );
    const ghostIds = new Set(ranked.slice(0, k).map((p) => p.id));
    // 离线/历史遗留的人不能继续占着「鬼」的位置
    for (const p of room.players.values()) {
      if (!p.online && p.role === 'it') p.role = 'hider';
    }
    for (const p of online) {
      const isGhost = ghostIds.has(p.id);
      if (isGhost) p.role = 'it';
      else if (p.role === 'it') p.role = 'hider';
      // 被抓的人继续走 45 秒回场倒计时，不因为换轮就瞬间复活
      if (!p.caught) p.graceUntil = now + 8 * 1000;
      if (isGhost && p.caught) {
        p.caught = false;
        p.caughtAt = 0;
        p.respawnAt = 0;
      }
    }
    const names = [...ghostIds].map((id) => (room.players.get(id) || {}).name).filter(Boolean).join('、');
    room.touchEvent('worldround', `第 ${round} 轮开始，本轮鬼：${names}`);
    this.broadcast(room);
  }

  /** 世界大厅心跳：每日刷新、轮次轮换、被抓自动回场（永不结算） */
  worldTick(room) {
    if (room.mode !== 'world') return;
    const now = Date.now();
    this.worldEnsureDay(room);
    const online = [...room.players.values()].filter((p) => p.online);
    const hasGhost = online.some((p) => p.role === 'it');
    const timeUp = now >= room.daily.roundEndsAt;
    const needGhost = online.length >= 2 && !hasGhost;
    if (online.length >= 2 && (timeUp || needGhost)) {
      // 补鬼最多 10 秒一次，避免轮次空转
      const last = room.daily.lastRotateAt || 0;
      if (timeUp || now - last > 10000) {
        room.daily.lastRotateAt = now;
        this.worldRotate(room, now);
      }
      this.worldExtraTick(room, now);
      return;
    }
    const respawn = (room.config.worldRespawnSec || 45) * 1000;
    for (const p of room.players.values()) {
      if (p.caught && !p.respawnAt) p.respawnAt = (p.caughtAt || now) + respawn;
      if (p.caught && p.respawnAt && now >= p.respawnAt) {
        p.caught = false;
        p.caughtAt = 0;
        p.respawnAt = 0;
        p.graceUntil = now + (room.config.worldGraceSec || 10) * 1000;
        room.touchEvent('worldrevive', `${p.name} 回场了（${Math.round(respawn / 1000)} 秒后自动复活）`);
      }
    }
    this.worldExtraTick(room, now);
  }


  /* ================= 世界大厅扩展玩法 ================= */

  /** 诊断：世界街区数量与异常，方便远程排查 */
  worldDiag() {
    const rooms = [];
    for (const r of this.rooms.values()) {
      if (r.mode !== 'world') continue;
      const online = [...r.players.values()].filter((p) => p.online).length;
      const withPos = [...r.players.values()].filter((p) => p.online && p.lat != null).length;
      rooms.push({
        code: r.code,
        online,
        withPos,
        supplies: (r.supplies || []).length,
        nextSupplyIn: r.daily ? Math.max(0, (r.daily.supplyAt || 0) - Date.now()) : null,
        round: r.daily ? r.daily.round : null,
        event: r.event ? r.event.name : null,
      });
    }
    return { rooms: rooms.slice(0, 40), errCount: this.errCount || 0, lastErr: this.lastErr || null };
  }

  /** 所有街区的在线总人数（"世界人数"用） */
  worldOnlineAll() {
    let n = 0;
    for (const r of this.rooms.values()) {
      if (r.mode !== 'world') continue;
      for (const p of r.players.values()) if (p.online) n++;
    }
    return n;
  }

  /** 每日个人任务（每人不同目标，只和当日种子有关，重连不变） */
  worldQuests(room, p) {
    const seed = `${room.daily.key}|${p.id}`;
    const h = (k) => this.hashStr(`${seed}|${k}`);
    return [
      { id: 'move', kind: 'move', label: '移动距离', unit: '米', target: 600 + (h('move') % 900), progress: 0, reward: 40, done: false },
      { id: 'online', kind: 'online', label: '累计在场时间', unit: '分钟', target: (10 + (h('online') % 15)) * 60, progress: 0, reward: 30, done: false },
      { id: 'act', kind: 'act', label: '完成任务/抓到人', unit: '次', target: 1 + (h('act') % 3), progress: 0, reward: 60, done: false },
    ];
  }

  /** 任务进度推进：达标自动结算，广播给全场 */
  worldQuestProgress(room, p, kind, amount) {
    if (!p.quests) p.quests = this.worldQuests(room, p);
    const q = p.quests.find((x) => x.kind === kind && !x.done);
    if (!q) return;
    q.progress += amount;
    if (q.progress >= q.target) {
      q.done = true;
      p.dailyScore = (p.dailyScore || 0) + q.reward;
      p.score = (p.score || 0) + q.reward;
      if (room.daily && room.daily.board) {
        room.daily.board.set(p.id, { id: p.id, name: p.name, score: p.dailyScore });
      }
      room.touchEvent('quest', `${p.name} 完成了今日任务「${q.label}」，+${q.reward} 分`);
      this.broadcast(room);
    }
  }

  /** 段位：按今日积分 */
  worldLevel(score) {
    const v = Math.max(0, Math.round(score || 0));
    const tiers = [[0, 1, '新手'], [100, 2, '猎手'], [250, 3, '老手'], [500, 4, '精英'], [900, 5, '王者']];
    let cur = tiers[0];
    for (const t of tiers) if (v >= t[0]) cur = t;
    const next = tiers.find((t) => t[0] > v);
    return { lv: cur[1], name: cur[2], next: next ? next[0] : null };
  }

  /** 天象：每轮换一次，影响抓人收益与鬼的数量 */
  worldNewEvent(room, now) {
    const list = [
      { kind: 'double', name: '赏金双倍', desc: '本轮抓人得分翻倍，抢分好时机', dur: 300000 },
      { kind: 'hunt', name: '猎潮', desc: '本轮多一只鬼，猫要更小心', dur: 300000 },
      { kind: 'fog', name: '迷雾', desc: '本轮鬼的雷达偏差更大，猫更容易躲', dur: 300000 },
    ];
    const k = list[this.hashStr(`${room.daily.seed}|${room.daily.round}|ev`) % list.length];
    room.event = { kind: k.kind, name: k.name, desc: k.desc, startedAt: now, endsAt: now + k.dur };
    room.touchEvent('worldevent', `本轮天象：${k.name} —— ${k.desc}`);
  }

  /** 空投：每 5 分钟在大家周围撒 3 个补给点 */
  worldSupplyTick(room, now) {
    if (!room.daily) return;
    room.supplies = (room.supplies || []).filter((s) => now < s.expiresAt);
    if (now < (room.daily.supplyAt || 0)) return;
    const online = [...room.players.values()].filter((p) => p.online && p.lat != null);
    // 人不够或还没拿到定位时先不排期，下一秒再看，免得空转掉一整轮 5 分钟
    if (online.length < 2) return;
    room.daily.supplyAt = now + 5 * 60 * 1000;
    const cx = online.reduce((a, p) => a + p.lat, 0) / online.length;
    const cy = online.reduce((a, p) => a + p.lng, 0) / online.length;
    const kinds = ['cloak', 'shield', 'bonus'];
    const bucket = Math.floor(now / 60000);
    room.supplies = [];
    for (let i = 0; i < 3; i++) {
      const h = this.hashStr(`${room.daily.key}|${bucket}|${i}`);
      const ang = ((h % 360) * Math.PI) / 180;
      const rad = 120 + (h % 380);
      const cosLat = Math.cos((cx * Math.PI) / 180) || 1;
      room.supplies.push({
        id: `S${bucket}_${i}`,
        kind: kinds[i],
        lat: +(cx + (Math.cos(ang) * rad) / 111320).toFixed(6),
        lng: +(cy + (Math.sin(ang) * rad) / (111320 * cosLat)).toFixed(6),
        expiresAt: now + 4 * 60 * 1000,
      });
    }
    room.touchEvent('supply', '空投落下：隐身斗篷 / 护盾 / 赏金补给，走到 40 米内可以领');
    this.broadcast(room);
  }

  /** 世界大厅的公共任务点：没人时就补，每 10 分钟刷新一批（猫打卡 +50） */
  worldEnsureTasks(room, now) {
    const due = !(room.taskPoints || []).length || now >= (room.daily.taskRefreshAt || 0);
    if (!due) return;
    const online = [...room.players.values()].filter((p) => p.online && p.lat != null);
    if (!online.length) return;
    const cx = online.reduce((a, p) => a + p.lat, 0) / online.length;
    const cy = online.reduce((a, p) => a + p.lng, 0) / online.length;
    room.seed = { lat: +cx.toFixed(6), lng: +cy.toFixed(6) };
    const n = 4;
    room.taskPoints = [];
    for (let i = 0; i < n; i++) {
      const bearing = Math.random() * Math.PI * 2;
      const dist = 150 + Math.random() * 400;
      const pt = offsetPoint(room.seed, dist, bearing);
      room.taskPoints.push({ id: `T${i + 1}`, lat: pt.lat, lng: pt.lng, doneBy: [] });
    }
    room.daily.taskRefreshAt = now + 10 * 60 * 1000;
    room.touchEvent('tasknew', '世界大厅的任务点刷新了（走到 40 米内打卡，+50 分）');
    this.broadcast(room);
    this.refineTasks(room);
  }

  /** 相邻 8 个街区的人数（方便找朋友） */
  worldNeighbors(room) {
    const m = /^W(-?\d+)_(-?\d+)_/.exec(String(room.code || ''));
    if (!m) return [];
    const gx = Number(m[1]);
    const gy = Number(m[2]);
    const out = [];
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        if (!dx && !dy) continue;
        let n = 0;
        for (let i = 1; i <= 20; i++) {
          const r = this.rooms.get(`W${gx + dx}_${gy + dy}_${i}`);
          if (!r || r.mode !== 'world') continue;
          n += [...r.players.values()].filter((p) => p.online).length;
        }
        if (n > 0) {
          const dir = `${dx > 0 ? '北' : dx < 0 ? '南' : ''}${dy > 0 ? '东' : dy < 0 ? '西' : ''}` || '旁';
          out.push({ code: `W${gx + dx}_${gy + dy}_1`, dir, online: n });
        }
      }
    }
    return out.slice(0, 8);
  }

  /** 每秒扩展心跳：空投、任务点、任务进度、逃生奖励、天象到期 */
  worldExtraTick(room, now) {
    this.worldSupplyTick(room, now);
    this.worldEnsureTasks(room, now);
    if (room.event && now >= room.event.endsAt) {
      room.touchEvent('worldevent', `${room.event.name} 结束了`);
      room.event = null;
      this.broadcast(room);
    }
    for (const p of room.players.values()) {
      if (!p.online) continue;
      if (!p.quests) p.quests = this.worldQuests(room, p);
      p.onlineSec = (p.onlineSec || 0) + 1;
      this.worldQuestProgress(room, p, 'online', 1);
      if (p.moveAcc && p.moveAcc >= 1) {
        const mv = Math.floor(p.moveAcc);
        p.moveAcc -= mv;
        this.worldQuestProgress(room, p, 'move', mv);
      }
      if (
        !p.caught &&
        p.role === 'hider' &&
        now - (p.surviveBonusAt || now) >= 90000 &&
        (p.roundSurviveBonus || 0) < 4
      ) {
        p.surviveBonusAt = now;
        p.roundSurviveBonus = (p.roundSurviveBonus || 0) + 1;
        p.dailyScore = (p.dailyScore || 0) + 10;
        if (room.daily.board) room.daily.board.set(p.id, { id: p.id, name: p.name, score: p.dailyScore });
        room.touchEvent('survive', `${p.name} 又躲过 90 秒，+10 分`);
        this.broadcast(room);
      }
    }
  }

  /** 领取空投补给 */
  pickSupply(room, playerId, supplyId) {
    if (room.mode !== 'world') return { error: '只有世界大厅有空投' };
    const p = room.players.get(playerId);
    if (!p) return { error: '玩家不存在' };
    if (p.caught) return { error: '你被抓了，等回场再抢' };
    if (p.lat == null) return { error: '请先获取定位' };
    const s = (room.supplies || []).find((x) => x.id === supplyId);
    if (!s) return { error: '这个补给已经被抢走了' };
    const d = haversine(p, s);
    if (d > 40) return { error: `还有 ${Math.round(d)} 米，走进 40 米内才能领` };
    const now = Date.now();
    room.supplies = room.supplies.filter((x) => x.id !== s.id);
    let text = '';
    if (s.kind === 'cloak') {
      p.hiddenUntil = Math.max(p.hiddenUntil || 0, now + 15000);
      text = '拿到隐身斗篷：雷达上看不到你 15 秒';
    } else if (s.kind === 'shield') {
      p.shieldUntil = now + 20000;
      text = '拿到护盾：20 秒内鬼抓不到你';
    } else {
      p.dailyScore = (p.dailyScore || 0) + 30;
      p.score = (p.score || 0) + 30;
      if (room.daily.board) room.daily.board.set(p.id, { id: p.id, name: p.name, score: p.dailyScore });
      text = '领到赏金补给：+30 分';
    }
    room.touchEvent('pick', `${p.name} ${text.split('：')[0]}`, { byId: playerId });
    this.broadcast(room);
    return { ok: true, text, kind: s.kind };
  }

  /** 世界大厅公共聊天 */
  chatPost(room, playerId, text) {
    const p = room.players.get(playerId);
    if (!p) return { error: '先进入世界大厅' };
    const now = Date.now();
    if (p.chatAt && now - p.chatAt < 4000) return { error: '发太快了，慢一点' };
    const t = String(text || '').replace(/[<>\r\n]/g, ' ').trim().slice(0, 60);
    if (!t) return { error: '说点什么吧' };
    p.chatAt = now;
    if (!room.chat) room.chat = [];
    room.chat.push({ at: now, name: p.name, id: playerId, text: t });
    if (room.chat.length > 40) room.chat.shift();
    this.broadcast(room);
    return { ok: true };
  }


  /** 世界大厅一次性输出：榜单/通缉/任务/空投/天象/聊天/战报/段位 */
  worldState(room, viewer, now) {
    const d = room.daily || {};
    const myScore = viewer ? (viewer.dailyScore || 0) : 0;
    return {
      dateKey: d.key || null,
      round: d.round || 0,
      roundEndsAt: d.roundEndsAt || 0,
      board: d.board ? [...d.board.values()].sort((a, b) => b.score - a.score).slice(0, 10) : [],
      myScore,
      myBounty: viewer ? (viewer.bounty || 0) : 0,
      respawnIn: viewer && viewer.caught && viewer.respawnAt ? Math.max(0, viewer.respawnAt - now) : 0,
      graceIn: viewer && viewer.graceUntil ? Math.max(0, viewer.graceUntil - now) : 0,
      level: this.worldLevel(myScore),
      wanted: d.wanted || null,
      quests: viewer ? (viewer.quests || []) : [],
      supplies: (room.supplies || []).map((s) => ({ id: s.id, kind: s.kind, lat: s.lat, lng: s.lng, expiresAt: s.expiresAt })),
      event: room.event
        ? { kind: room.event.kind, name: room.event.name, desc: room.event.desc, endsAt: room.event.endsAt }
        : null,
      chat: (room.chat || []).slice(-8),
      feed: (room.events || []).slice(-12).map((e) => ({ at: e.at, text: e.text, kind: e.kind })),
      streak: viewer
        ? {
            catch: viewer.catchStreak || 0,
            survive: viewer.surviveSince ? Math.max(0, Math.floor((now - viewer.surviveSince) / 1000)) : 0,
            shieldIn: viewer.shieldUntil ? Math.max(0, viewer.shieldUntil - now) : 0,
            cloakIn: viewer.hiddenUntil ? Math.max(0, viewer.hiddenUntil - now) : 0,
          }
        : null,
      onlineAll: this.worldOnlineAll(),
      neighbors: this.worldNeighbors(room),
      sectorCap: room.config.worldSectorCap,
      sectorName: String(room.code || '').split('_').slice(-1)[0] || '',
    };
  }

  /** 世界大厅：公共房间，所有玩家都能进，无房主，人齐自动开局 */
  worldRoom() {
    let r = this.rooms.get('WORLD');
    if (r) return r;
    r = this.createRoom('__world__', '世界大厅');
    this.rooms.delete(r.code);
    r.code = 'WORLD';
    r.isPublic = true;
    r.hostId = '__world__';
    r.players.delete('__world__');
    r.config.maxPlayers = 30;
    this.rooms.set('WORLD', r);
    return r;
  }

  /** 世界大厅的自动轮转：人数够就开局，打完停一会儿自动开下一局 */


  /* ---- 阶段控制 ---- */

  startGame(room, configPatch, ghostId) {
    if (room.phase === 'hiding' || room.phase === 'seeking') {
      return { error: '游戏已经开始了' };
    }
    // 先把已掉线的人清出房间，避免抽到"鬼"却不在场
    for (const p of [...room.players.values()]) {
      if (!p.online) room.players.delete(p.id);
    }
    const players = [...room.players.values()];
    if (players.length < 2) return { error: '至少需要 2 名在线玩家才能开始' };

    room.config = clampConfig(configPatch, DEFAULT_CONFIG);
    room.result = null;
    room.events = [];
    room.radarCache.clear();
    room.pendingCatch = null;
    room.roundStartedAt = Date.now();

    // 以房主（或第一位有坐标的人）为圆心
    const anchor = players.find((p) => p.id === room.hostId && p.lat != null) ||
      players.find((p) => p.lat != null) || null;
    room.seed = anchor ? { lat: anchor.lat, lng: anchor.lng } : { lat: 39.9042, lng: 116.4074 };

    // 抽签：指定鬼优先，其余按 ghostCount 随机补足（至少留 1 只猫）
    const want = Math.max(1, Math.min(room.config.ghostCount || 1, players.length - 1));
    const ghosts = [];
    if (ghostId && room.players.has(ghostId)) ghosts.push(room.players.get(ghostId));
    const pool = players.filter((p) => !ghosts.includes(p));
    while (ghosts.length < want && pool.length) {
      ghosts.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
    }
    for (const p of players) {
      p.role = 'hider';
      p.caught = false;
      p.caughtAt = 0;
      p.score = 0;
      p.survivedMs = 0;
      p.tasksDone = 0;
      p.hiddenUntil = 0;
      p.hideCooldownUntil = 0;
      p.roundStartedAt = room.roundStartedAt;
    }
    for (const g of ghosts) g.role = 'it';

    // 生成任务点（只有猫能打卡得分）
    room.taskPoints = [];
    for (let i = 0; i < room.config.taskCount; i++) {
      const bearing = Math.random() * Math.PI * 2;
      const dist = 180 + Math.random() * 320;
      const pt = offsetPoint(room.seed, dist, bearing);
      room.taskPoints.push({ id: `T${i + 1}`, lat: pt.lat, lng: pt.lng, doneBy: [] });
    }

    room.phase = 'hiding';
    room.phaseEndsAt = Date.now() + room.config.hideSeconds * 1000;
    const ghostNames = ghosts.map((g) => g.name).join('、');
    const hiderCount = players.length - ghosts.length;
    room.touchEvent(
      'phase',
      `游戏开始！${ghostNames} 是「鬼」（${ghosts.length} 鬼 ${hiderCount} 猫），全体闭眼，${room.config.hideSeconds} 秒后开始搜寻`
    );
    this.schedulePhase(room);
    this.broadcast(room);
    this.refineTasks(room);   // 异步按实地情况校正点位（水面等不合理位置会被重新挑）
    return { ok: true, ghostId: ghosts[0] ? ghosts[0].id : null, ghostIds: ghosts.map((g) => g.id) };
  }

  /**
   * 按实地情况校正任务点：如果落在水面（或其它明显不合理的位置），重新挑一个。
   * 不阻塞开局，几秒内完成并广播更新。
   */
  /** 房主一键重排全部任务点（避开水面等不合理位置） */
  reTask(room) {
    if (room.phase === 'lobby') return { error: '还没开局，先开始游戏' };
    for (const t of room.taskPoints) {
      const bearing = Math.random() * Math.PI * 2;
      const dist = 150 + Math.random() * 280;
      const p = offsetPoint(room.seed, dist, bearing);
      t.lat = p.lat;
      t.lng = p.lng;
      t.verified = false;
      t.title = null;
      t.label = null;
      t.kind = null;
      t.moved = false;
    }
    room.touchEvent('tasknew', '房主重排了任务点，位置和任务都换了一批');
    this.broadcast(room);
    this.refineTasks(room);
    return { ok: true };
  }

  async refineTasks(room) {
    try {
      for (const t of room.taskPoints) {
        if (t.verified) continue;
        await this.refineOne(room, t);
      }
      if (room.phase !== 'lobby') {
        room.touchEvent('taskrefine', '任务点已按实地情况重新挑选（水面、马路边会被排除）');
        this.broadcast(room);
      }
    } catch (e) {
      console.log('[task] 校正失败：', e.message);
    }
  }

  /** 单个任务点：水面则换点，并生成对应的拍照任务文案 */
  async refineOne(room, t) {
    let spot = { lat: t.lat, lng: t.lng };
    let info = { kind: 'unknown' };
    try { info = await classify(spot.lat, spot.lng); } catch (e) { /* 用未校验的候选点 */ }

    let tries = 0;
    while (info.kind === 'water' && tries < 7) {
      tries++;
      const bearing = Math.random() * Math.PI * 2;
      const dist = 150 + Math.random() * 280;
      const candidate = offsetPoint(room.seed, dist, bearing);
      spot = candidate;
      try { info = await classify(candidate.lat, candidate.lng); } catch (e) { break; }
    }

    const task = makeTask(info.kind);
    t.lat = spot.lat;
    t.lng = spot.lng;
    t.kind = info.kind;
    t.label = task.label;
    t.title = task.title;
    t.verified = true;
    t.moved = tries > 0;
    return t;
  }

  schedulePhase(room) {
    if (room.timer) clearTimeout(room.timer);
    const delay = Math.max(0, room.phaseEndsAt - Date.now());
    room.timer = setTimeout(() => this.onPhaseTimeout(room), delay + 30);
  }

  onPhaseTimeout(room) {
    const now = Date.now();
    console.log(`[phase] 房间 ${room.code} 定时器触发，当前阶段 ${room.phase}`);
    if (room.phase === 'hiding') {
      room.phase = 'seeking';
      room.phaseEndsAt = now + room.config.seekSeconds * 1000;
      room.radarCache.clear();
      room.touchEvent('phase', '搜寻开始！鬼出发了，猫快躲好');
      this.schedulePhase(room);
      this.scheduleExtraTask(room);
      this.scheduleSniff(room);
      this.broadcast(room);
    } else if (room.phase === 'seeking') {
      this.endGame(room, 'timeup');
    }
  }

  /** 搜寻阶段每 90 秒补一个任务点，制造中途的新目标 */
  scheduleExtraTask(room) {
    if (room.taskTimer) clearTimeout(room.taskTimer);
    const every = room.config.extraTaskEvery;
    if (!every || every < 20) return;
    room.taskTimer = setTimeout(() => {
      room.taskTimer = null;
      if (room.phase !== 'seeking') return;
      const cap = room.config.taskCount + 3;
      if (room.taskPoints.length >= cap) return;

      const bearing = Math.random() * Math.PI * 2;
      const dist = 200 + Math.random() * 400;
      const pt = offsetPoint(room.seed, dist, bearing);
      const id = 'T' + (room.taskPoints.length + 1);
      const fresh = { id, lat: pt.lat, lng: pt.lng, doneBy: [], verified: false };
      room.taskPoints.push(fresh);
      room.touchEvent('tasknew', `新任务点 ${id} 已发布（+50 分），快去看看`, { pointId: id });
      this.broadcast(room);
      this.refineOne(room, fresh).then((t) => {
        if (room.phase === 'seeking' && t && t.title) this.broadcast(room);
      }).catch(() => {});
      this.scheduleExtraTask(room);
    }, every * 1000);
  }

  /** 鬼的嗅探：每 sniffEvery 秒告诉鬼最近一只猫的大致方位与模糊距离（不暴露精确坐标） */
  scheduleSniff(room) {
    if (room.sniffTimer) clearTimeout(room.sniffTimer);
    const every = room.config.sniffEvery;
    if (!every || every < 20) return;
    room.sniffTimer = setTimeout(() => {
      room.sniffTimer = null;
      if (room.phase !== 'seeking') return;
      const ghosts = room.ghosts();
      if (!ghosts.length) return;
      const now = Date.now();
      room.sniffBy = room.sniffBy || {};
      for (const ghost of ghosts) {
        let best = null;
        for (const p of room.players.values()) {
          if (p.role !== 'hider' || p.caught) continue;
          if (p.lat == null || !p.online) continue;
          if (p.hiddenUntil && p.hiddenUntil > now) continue; // 屏息中的猫闻不到
          const d = haversine(ghost, p);
          if (!best || d < best.d) best = { p, d };
        }
        if (best) {
          const dir = bearingName(ghost, best.p);
          const bucket = Math.max(50, Math.round(best.d / 50) * 50);
          room.sniffBy[ghost.id] = { dir, distance: bucket, targetId: best.p.id, at: now };
        } else {
          room.sniffBy[ghost.id] = { dir: null, distance: null, at: now };
        }
      }
      room.sniff = room.sniffBy[ghosts[0].id] || null;
      this.broadcast(room);
      this.scheduleSniff(room);
    }, every * 1000);
  }

  endGame(room, reason) {
    console.log(`[phase] 房间 ${room.code} 结算，原因 ${reason}`);
    if (!room.ghost() && reason !== 'timeup') reason = 'ghostgone';    if (room.timer) {
      clearTimeout(room.timer);
      room.timer = null;
    }
    if (room.taskTimer) {
      clearTimeout(room.taskTimer);
      room.taskTimer = null;
    }
    if (room.sniffTimer) {
      clearTimeout(room.sniffTimer);
      room.sniffTimer = null;
    }
    // 存活到底的猫：+30，另外按坚持时长每满 10 秒再 +1（最多 +60）
    const roundMs = room.roundStartedAt ? Date.now() - room.roundStartedAt : 0;
    for (const p of room.players.values()) {
      if (p.role === 'hider' && !p.caught) {
        p.survivedMs = roundMs;
        p.score += 30 + Math.min(60, Math.floor(roundMs / 10000));
      }
    }
    room.pendingCatch = null;
    room.phase = 'ended';
    room.phaseEndsAt = 0;

    const rankings = [...room.players.values()]
      .map((p) => ({
        id: p.id,
        name: p.name,
        role: p.role,
        score: p.score,
        caught: p.caught,
        tasksDone: p.tasksDone,
      }))
      .sort((a, b) => b.score - a.score);

    room.result = {
      reason,
      endedAt: Date.now(),
      config: room.config,
      rankings,
      ghost: rankings.find((r) => r.role === 'it') || null,
      ghosts: rankings.filter((r) => r.role === 'it'),
      caughtCount: rankings.filter((r) => r.role === 'hider' && r.caught).length,
      hiderCount: rankings.filter((r) => r.role === 'hider').length,
    };

    this.history.unshift({
      code: room.code,
      endedAt: room.result.endedAt,
      reason,
      config: room.config,
      rankings,
    });
    this.history = this.history.slice(0, HISTORY_MAX);
    this.saveHistory();

    const words = {
      timeup: '时间到，本局结束',
      allcaught: '所有猫都被抓住了，本局结束',
      ghostgone: '鬼离开了房间，本局提前结束',
    };
    room.touchEvent('phase', words[reason] || '本局结束');
    this.broadcast(room);
  }

  /* ---- 玩家动作 ---- */

  updatePosition(room, playerId, pos) {
    const p = room.players.get(playerId);
    if (!p) return;
    const lat = Number(pos.lat);
    const lng = Number(pos.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return;
    // 校准过就把这台设备的系统偏差扣掉（offset = 本机读数 - 全队中位读数）
    let clat = lat;
    let clng = lng;
    if (p.calibOffset) {
      clat -= p.calibOffset.lat;
      clng -= p.calibOffset.lng;
    }
    p.lat = +clat.toFixed(6);
    p.lng = +clng.toFixed(6);
    p.acc = Number.isFinite(Number(pos.acc)) ? Math.round(Number(pos.acc)) : null;

    // 记录最近 8 次精度，取中位数判断定位质量排名
    if (p.acc != null) {
      p.accSamples.push(p.acc);
      if (p.accSamples.length > 8) p.accSamples.shift();
    }

    // 校准窗口内收集样本（精度差于 60 米的明显不可信，直接不参与；好的机器权重更高）
    if (room.calib && room.calib.active && p.acc != null && p.acc <= 60) {
      const arr = room.calib.samples.get(playerId) || [];
      arr.push({ lat: p.lat, lng: p.lng, acc: p.acc, t: Date.now() });
      if (arr.length > 400) arr.shift();
      room.calib.samples.set(playerId, arr);
    }
    if (room.mode === 'world') {
      if (p.prevLat != null && p.prevLng != null) {
        const step = haversine(p, { lat: p.prevLat, lng: p.prevLng });
        if (step > 2 && step < 200) p.moveAcc = (p.moveAcc || 0) + step;
      }
      p.prevLat = p.lat;
      p.prevLng = p.lng;
    }
    if (Number.isFinite(Number(pos.heading))) p.heading = Math.round(Number(pos.heading));
    p.lastSeen = Date.now();
    p.online = true;
  }

  /**
   * 抓捕第一步：鬼发起。要求「贴得非常近 + 双方定位精度足够」，
   * 然后生成一条待确认请求，必须由被抓的猫点了「确认」才算成立。
   */
  requestCatch(room, byId, targetId) {
    if (room.phase !== 'seeking') return { error: '现在不能抓捕（还没进入搜寻阶段）' };
    const by = room.players.get(byId);
    const target = room.players.get(targetId);
    if (!by || !target) return { error: '玩家不存在' };
    if (by.role !== 'it') return { error: '只有「鬼」可以抓捕' };
    if (target.role !== 'hider' || target.caught) return { error: '这只猫已经被抓住了' };
    if (by.lat == null || target.lat == null) return { error: '位置信息不足，无法判定' };

    const now = Date.now();
    if (room.pendingCatch && room.pendingCatch.expiresAt > now) {
      return { error: '上一次抓捕还在等对方确认' };
    }
    if (target.lastSeen && now - target.lastSeen > 30000) {
      return { error: `${target.name} 的信号中断了（超过 30 秒没上报位置）` };
    }
    if (by.lastSeen && now - by.lastSeen > 30000) {
      return { error: '你自己的定位刚刚断过，等信号恢复再抓' };
    }

    const accBy = by.acc || 0;
    const accTarget = target.acc || 0;
    if (accBy > room.config.minAccuracy || accTarget > room.config.minAccuracy) {
      return {
        error: `定位精度不够（你 ${Math.round(accBy)} 米 / 对方 ${Math.round(accTarget)} 米），需要都小于 ${room.config.minAccuracy} 米`,
      };
    }

    if (target.graceUntil && now < target.graceUntil) {
      return { error: `${target.name} 刚回场，还有 ${Math.ceil((target.graceUntil - now) / 1000)} 秒保护期` };
    }
    if (by.graceUntil && now < by.graceUntil) {
      return { error: `你刚上岗，还有 ${Math.ceil((by.graceUntil - now) / 1000)} 秒保护期` };
    }

    const d = haversine(by, target);
    if (d > room.config.catchRadius) {
      return { error: `相距 ${Math.round(d)} 米，必须贴到 ${room.config.catchRadius} 米以内才算抓到` };
    }

    const req = {
      id: 'C' + crypto.randomBytes(3).toString('hex'),
      byId,
      byName: by.name,
      targetId,
      targetName: target.name,
      distance: +(d.toFixed(1)),
      createdAt: now,
      expiresAt: now + room.config.confirmWindowMs,
    };
    room.pendingCatch = req;
    room.touchEvent('catchreq', `${by.name} 已经贴到 ${target.name} 身边（${Math.round(d)} 米），等待对方确认`, {
      byId,
      targetId,
    });
    this.broadcast(room);
    return { ok: true, request: req };
  }

  /** 抓捕第二步：被抓的猫确认（或被判无效） */
  confirmCatch(room, playerId, requestId, accept) {
    const req = room.pendingCatch;
    if (!req || req.id !== requestId) return { error: '这次抓捕请求已失效' };
    if (req.targetId !== playerId) return { error: '只有被抓住的人可以确认' };

    const now = Date.now();
    if (now > req.expiresAt) {
      room.pendingCatch = null;
      this.broadcast(room);
      return { error: '确认超时，这次抓捕不算' };
    }

    const by = room.players.get(req.byId);
    const target = room.players.get(req.targetId);
    if (!by || !target) {
      room.pendingCatch = null;
      return { error: '有玩家已经离开' };
    }

    if (!accept) {
      room.pendingCatch = null;
      room.touchEvent('catchreject', `${target.name} 表示没有被抓（当时相距 ${req.distance} 米）`);
      this.broadcast(room);
      return { ok: true, accepted: false };
    }

    // 确认的那一瞬间再复核一次距离，防止确认前已经跑开
    const d = haversine(by, target);
    const limit = room.config.catchRadius * room.config.catchGrace;
    if (d > limit) {
      room.pendingCatch = null;
      room.touchEvent('catchreject', `确认时双方已相距 ${Math.round(d)} 米，抓捕不成立`);
      this.broadcast(room);
      return { error: `确认时你们已相距 ${Math.round(d)} 米，超过 ${Math.round(limit)} 米，不算被抓` };
    }

    target.caught = true;
    target.caughtAt = now;
    target.survivedMs = Math.max(0, now - (target.roundStartedAt || room.roundStartedAt || room.createdAt));

    if (room.mode === 'world') {
      this.worldEnsureDay(room);
      // 护盾：领到空投后 20 秒内抓不到
      if (target.shieldUntil && now < target.shieldUntil) {
        room.pendingCatch = null;
        room.touchEvent('catchreject', `${target.name} 身上有护盾，这次抓捕无效`);
        this.broadcast(room);
        return { error: `${target.name} 有护盾，还剩 ${Math.ceil((target.shieldUntil - now) / 1000)} 秒` };
      }
      const tb = target.bounty || 100;
      const wanted = room.daily.wanted;
      const isWanted = !!(wanted && wanted.id === target.id);
      const isDouble = !!(room.event && room.event.kind === 'double');
      by.catchStreak = (by.catchStreak || 0) + 1;
      by.bestStreak = Math.max(by.bestStreak || 0, by.catchStreak);
      const streakBonus = Math.min(0.5, Math.max(0, by.catchStreak - 1) * 0.1);
      let gain = Math.max(20, Math.round(tb * 0.6));
      if (isDouble) gain *= 2;
      if (isWanted) gain *= 2;
      gain = Math.round(gain * (1 + streakBonus));
      by.score = (by.score || 0) + gain;
      by.dailyScore = (by.dailyScore || 0) + gain;
      by.catches = (by.catches || 0) + 1;
      target.respawnAt = now + (room.config.worldRespawnSec || 45) * 1000;
      target.bounty = Math.max(50, Math.round(tb * 0.4));
      target.dailyScore = Math.max(0, (target.dailyScore || 0) - 10);
      target.catchStreak = 0;
      target.surviveSince = 0;
      target.roundSurviveBonus = 0;
      room.daily.board.set(by.id, { id: by.id, name: by.name, score: by.dailyScore });
      room.daily.board.set(target.id, { id: target.id, name: target.name, score: target.dailyScore });
      this.worldQuestProgress(room, by, 'act', 1);
      if (by.actionCount != null) by.actionCount += 1;
      // 通缉令：今日榜首达到 60 分就挂上通缉，抓他得分再翻倍
      const top = [...room.daily.board.values()].sort((a, b) => b.score - a.score)[0];
      if (top && top.score >= 60 && (!wanted || wanted.id !== top.id)) {
        const tp = room.players.get(top.id);
        room.daily.wanted = { id: top.id, name: top.name, bounty: tp ? tp.bounty : 200 };
        room.touchEvent('wanted', `${top.name} 成为今日通缉目标（悬赏 ${room.daily.wanted.bounty} 分），抓住他得分翻倍`);
      }
      room.pendingCatch = null;
      const tags = `${isWanted ? '·通缉翻倍 ' : ''}${isDouble ? '·天象翻倍 ' : ''}${by.catchStreak > 1 ? `·连抓 ${by.catchStreak}` : ''}`;
      room.touchEvent(
        'catch',
        `${by.name} 抓住 ${target.name}，悬赏 +${gain}${tags}（对方 ${Math.round((room.config.worldRespawnSec || 45))} 秒后回场）`,
        { byId: req.byId, targetId: req.targetId }
      );
      this.broadcast(room);
      return { ok: true, accepted: true, distance: +(d.toFixed(1)), world: true, gain };
    }

    by.score += 100;
    room.pendingCatch = null;
    room.touchEvent('catch', `${by.name} 抓住了 ${target.name}（相距 ${Math.round(d)} 米，双方已确认）`, {
      byId: req.byId,
      targetId: req.targetId,
    });
    if (room.aliveHiders().length === 0) {
      this.endGame(room, 'allcaught');
    } else {
      this.broadcast(room);
    }
    return { ok: true, accepted: true, distance: +(d.toFixed(1)) };
  }

  /* ---- 多设备定位校准 ---- */

  /** 房主发起：所有人走到一起站 12 秒，用中位读数对齐各机偏差 */
  startCalib(room, byId, seconds) {
    if (room.hostId !== byId) return { error: '只有房主可以发起定位校准' };
    if (room.phase === 'ended') return { error: '本局已经结束了' };
    const def = (room.config && room.config.calibSeconds) || 15;
    const sec = Math.min(30, Math.max(8, Math.round(Number(seconds) || def)));
    room.calib = {
      active: true,
      startedAt: Date.now(),
      endsAt: Date.now() + sec * 1000,
      samples: new Map(),
      result: null,
    };
    room.touchEvent('calib', `开始定位校准：所有人走到一起站好别动，${sec} 秒`);
    this.broadcast(room);
    return { ok: true, endsAt: room.calib.endsAt, seconds: sec };
  }

  finishCalib(room) {
    const c = room.calib;
    if (!c || !c.active) return;
    c.active = false;

    const per = new Map();
    for (const [pid, arr] of c.samples) {
      const p = room.players.get(pid);
      if (!p || !arr.length) continue;
      per.set(pid, {
        lat: medianOf(arr.map((x) => x.lat)),
        lng: medianOf(arr.map((x) => x.lng)),
        acc: Math.round(medianOf(arr.map((x) => x.acc)) || 99),
        n: arr.length,
      });
    }

    if (per.size < 2) {
      const online = [...room.players.values()].filter((p) => p.online).length;
      const withPos = [...room.players.values()].filter((p) => p.lat != null).length;
      let reason = `参与校准的设备不足 2 台（在线 ${online} 人，有定位 ${withPos} 人，采集到 ${per.size} 台）`;
      if (online >= 2 && withPos < 2) reason += '：请检查手机的定位权限是否给到「始终允许」，并到空旷处等 10 秒';
      else if (withPos >= 2) reason += '：定位精度都差于 60 米，请走到空旷处重新校准';
      c.result = { ok: false, at: Date.now(), reason, applied: [], devices: [], collectors: [...c.samples.keys()] };
      room.touchEvent('calibfail', '校准失败：' + reason);
      this.broadcast(room);
      return;
    }

    // 基准 = 全场最准的那台设备的读数（用户要求：用最准的手机当基准）
    const ranked = [...per.entries()].sort((a, b) => a[1].acc - b[1].acc);
    const anchorPid = ranked[0][0];
    const anchorV = ranked[0][1];
    const cLat = anchorV.lat;
    const cLng = anchorV.lng;
    const applied = [];
    for (const [pid, v] of per) {
      const p = room.players.get(pid);
      const meters = haversine({ lat: cLat, lng: cLng }, { lat: v.lat, lng: v.lng });
      if (meters > 60) {
        applied.push({ pid, name: p.name, skipped: true, meters: Math.round(meters), acc: v.acc });
        continue;
      }
      if (pid === anchorPid) {
        p.calibOffset = { lat: 0, lng: 0 };
      } else {
        p.calibOffset = { lat: v.lat - cLat, lng: v.lng - cLng };
      }
      p.calibAt = Date.now();
      applied.push({ pid, name: p.name, meters: +meters.toFixed(1), acc: v.acc, n: v.n, anchor: pid === anchorPid });
    }

    const okCount = applied.filter((a) => !a.skipped).length;
    c.result = {
      ok: true,
      at: Date.now(),
      applied,
      anchor: { name: ranked[0][1] ? room.players.get(anchorPid).name : null, acc: anchorV.acc, pid: anchorPid },
      skipped: applied.filter((a) => a.skipped).length,
    };
    room.touchEvent(
      'calibok',
      `定位校准完成：以「${room.players.get(anchorPid).name}」为基准（精度 ${anchorV.acc} 米），${okCount - 1} 台设备已对齐`
    );
    this.broadcast(room);
  }

  /** 当前精度最好的那台设备（排名 1） */
  bestDevice(room) {
    const list = [...room.players.values()]
      .filter((p) => p.acc != null)
      .map((p) => ({ name: p.name, acc: p.acc }));
    if (!list.length) return null;
    list.sort((a, b) => a.acc - b.acc);
    return list[0];
  }

  /** 清理超时未确认的抓捕请求（由 server.js 每秒调用） */
  sweepPending() {
    const now = Date.now();
    for (const room of this.rooms.values()) {
      try {
        this.worldTick(room);
      } catch (e) {
        // 一个街区出错不能连带把后面的街区都停摆
        this.lastErr = { code: room.code, msg: e.message, at: now };
        this.errCount = (this.errCount || 0) + 1;
      }
      // 超过 2 分钟没上报过位置的人从房间清掉（世界大厅会长期挂着）
      for (const p of [...room.players.values()]) {
        if (!p.online && p.lastSeen && now - p.lastSeen > 120000) room.players.delete(p.id);
        else if (!p.online && !p.lastSeen && now - (p.joinedAt || room.createdAt) > 120000) room.players.delete(p.id);
      }
      if (room.calib && room.calib.active && now > room.calib.endsAt) this.finishCalib(room);
      if (room.pendingCatch && now > room.pendingCatch.expiresAt) {
        room.pendingCatch = null;
        room.touchEvent('catchreject', '抓捕确认超时，自动失效');
        this.broadcast(room);
      }
    }
  }

  /** 猫的主动技能：屏息 20 秒，期间从鬼的雷达上彻底消失，冷却 2 分钟 */
  useGasp(room, playerId) {
    if (room.phase !== 'seeking') return { error: '只能在搜寻阶段屏息' };
    const p = room.players.get(playerId);
    if (!p || p.role !== 'hider') return { error: '只有猫可以屏息' };
    if (p.caught) return { error: '你已经被抓住了' };
    const now = Date.now();
    if (p.hiddenUntil > now) return { error: '正在屏息中' };
    if (p.hideCooldownUntil > now) {
      return { error: `冷却中，还要 ${Math.ceil((p.hideCooldownUntil - now) / 1000)} 秒` };
    }
    p.hiddenUntil = now + 20000;
    p.hideCooldownUntil = now + 20000 + 120000;
    room.touchEvent('gasp', `${p.name} 屏住了呼吸，从雷达上消失了 20 秒`);
    this.broadcast(room);
    return { ok: true, hiddenUntil: p.hiddenUntil };
  }

  checkTask(room, playerId, pointId) {
    if (room.phase !== 'seeking' && room.phase !== 'hiding') return { error: '游戏未开始' };
    const p = room.players.get(playerId);
    const pt = room.taskPoints.find((t) => t.id === pointId);
    if (!p || !pt) return { error: '任务点不存在' };
    if (p.role !== 'hider') return { error: '只有猫可以打卡任务点' };
    if (p.caught) return { error: '你已经被抓住了，无法打卡' };
    if (pt.doneBy.includes(playerId)) return { error: '这个任务点你已经打过了' };
    if (p.lat == null) return { error: '请先获取定位' };
    const d = haversine(p, pt);
    if (d > room.config.taskRadius) {
      return { error: `距离任务点还有 ${Math.round(d)} 米（需进入 ${room.config.taskRadius} 米）` };
    }
    pt.doneBy.push(playerId);
    p.tasksDone += 1;
    p.score += 50;
    if (room.mode === 'world') {
      p.dailyScore = (p.dailyScore || 0) + 50;
      if (room.daily && room.daily.board) {
        room.daily.board.set(p.id, { id: p.id, name: p.name, score: p.dailyScore });
      }
      p.actionCount = (p.actionCount || 0) + 1;
      this.worldQuestProgress(room, p, 'act', 1);
    }
    room.touchEvent('task', `${p.name} 打卡了任务点 ${pt.id}，+50 分`);
    this.broadcast(room);
    return { ok: true };
  }

  resetRoom(room) {
    if (room.timer) {
      clearTimeout(room.timer);
      room.timer = null;
    }
    if (room.taskTimer) {
      clearTimeout(room.taskTimer);
      room.taskTimer = null;
    }
    room.phase = 'lobby';
    room.phaseEndsAt = 0;
    room.result = null;
    room.taskPoints = [];
    room.events = [];
    room.radarCache.clear();
    room.pendingCatch = null;
    for (const p of room.players.values()) {
      p.role = 'hider';
      p.caught = false;
      p.score = 0;
      p.tasksDone = 0;
      p.survivedMs = 0;
      p.joinedAt = Date.now();
    }
    if (room.sniffTimer) { clearTimeout(room.sniffTimer); room.sniffTimer = null; }
    room.sniff = null;
    room.touchEvent('phase', '房主重置了房间，回到准备状态');
    this.broadcast(room);
  }

  removePlayer(room, playerId) {
    const p = room.players.get(playerId);
    if (!p) return;
    const wasGhost = p.role === 'it';
    room.players.delete(playerId);
    room.touchEvent('leave', `${p.name} 离开了房间`);
    if (wasGhost && (room.phase === 'hiding' || room.phase === 'seeking')) {
      this.endGame(room, 'ghostgone');
      return;
    }
    if (room.hostId === playerId) {
      const next = [...room.players.values()][0];
      room.hostId = next ? next.id : null;
    }
    this.broadcast(room);
  }

  /* ---- 视角裁剪 + 序列化 ---- */

  /** 生成某个玩家看到的状态：鬼看不到猫的真实坐标 */
  stateFor(room, viewerId) {
    const viewer = room.players.get(viewerId);
    const cfg = room.config;
    const radarOn = room.phase === 'seeking' && cfg.radar !== 'off';
    const now = Date.now();

    // 模糊模式下每 12 秒重新抖动一次坐标，保证同一窗口内看到的是稳定的假点
    if (room.phase === 'seeking' && cfg.radar === 'fuzzy') {
      if (now - room.radarAt > RADAR_REFRESH_MS.fuzzy) {
        room.radarAt = now;
        room.radarCache.clear();
      }
    }

    const fakePos = (id, real) => {
      if (!real || real.lat == null) return null;
      if (cfg.radar === 'exact') return { lat: real.lat, lng: real.lng };
      let c = room.radarCache.get(id);
      if (!c) {
        const b = Math.random() * Math.PI * 2;
        const r = FUZZY_METERS * (0.5 + Math.random() * 0.8);
        c = offsetPoint(real, r, b);
        room.radarCache.set(id, c);
      }
      return c;
    };

    const players = [...room.players.values()].map((p) => {
      const isSelf = p.id === viewerId;
      const isGhostViewer = viewer && viewer.role === 'it';
      const isHiding = room.phase === 'hiding';
      let lat = p.lat;
      let lng = p.lng;
      let hidden = false;

      const other = !isSelf;
      // 躲藏阶段：任何人（除自己）位置都不外露
      if (other && isHiding) hidden = true;
      // 搜寻阶段：鬼看猫要走雷达（可能模糊或延迟）
      if (other && isGhostViewer && p.role === 'hider' && room.phase === 'seeking') {
        if (p.hiddenUntil > now) {
          // 屏息中：雷达上彻底消失
          hidden = true;
        } else if (cfg.radar === 'off') {
          hidden = true;
        } else {
          const f = fakePos(p.id, p);
          if (f) {
            lat = f.lat;
            lng = f.lng;
          }
        }
      }
      // 离线/超时的人位置也要隐藏
      if (other && p.lastSeen && now - p.lastSeen > 60000) hidden = true;

      return {
        id: p.id,
        name: p.name,
        role: p.role,
        lat: hidden ? null : lat,
        lng: hidden ? null : lng,
        acc: hidden ? null : p.acc,
        online: !!p.online,
        gasping: p.hiddenUntil > now,
        gaspCooldown: Math.max(0, p.hideCooldownUntil - now),
        caught: p.caught,
        caughtAt: p.caughtAt,
        score: p.score,
        tasksDone: p.tasksDone,
        isHost: p.id === room.hostId,
        isSelf,
        accMedian: p.accSamples.length ? Math.round(medianOf(p.accSamples)) : p.acc,
        qualityRank: 0,
        calibrated: !!p.calibAt,
        calibMeters: p.calibOffset ? offsetMeters(p.calibOffset.lat, p.calibOffset.lng, p.lat) : null,
        ghosted: hidden, // 客户端据此显示"信号丢失"
      };
    });

    // 定位质量排名：精度中位数越小越靠前，第 1 名就是"基准设备"
    players
      .filter((p) => p.accMedian != null && p.lat != null)
      .sort((a, b) => a.accMedian - b.accMedian)
      .forEach((p, i) => { p.qualityRank = i + 1; });

    return {
      calib: {
        active: !!(room.calib && room.calib.active),
        endsAt: room.calib ? room.calib.endsAt : 0,
        result: room.calib ? room.calib.result : null,
        myOffset: viewer && viewer.calibOffset
          ? Math.round(Math.hypot(viewer.calibOffset.lat * 111320, viewer.calibOffset.lng * 111320 * Math.cos((viewer.lat || 0) * Math.PI / 180)))
          : null,
        collecting: room.calib && room.calib.active ? room.calib.samples.size : 0,
        online: [...room.players.values()].filter((p) => p.online).length,
      },
      code: room.code,
      phase: room.phase,
      phaseEndsAt: room.phaseEndsAt,
      serverNow: now,
      hostId: room.hostId,
      config: room.config,
      players,
      taskPoints: room.taskPoints.map((t) => ({
        id: t.id,
        lat: t.lat,
        lng: t.lng,
        doneBy: t.doneBy,
        title: t.title || null,
        label: t.label || null,
        kind: t.kind || null,
        moved: !!t.moved,
      })),
      seed: room.seed,
      events: room.events.slice(-6),
      world: room.mode === 'world' ? this.worldState(room, viewer, now) : null,
      voice: [...(room.voice || [])],
      nearby: viewer && viewer.lat != null
        ? [...room.players.values()].filter(
            (p) => p.online && p.id !== viewer.id && p.lat != null && haversine(viewer, p) < 2000
          ).length
        : 0,
      sniff: viewer && viewer.role === 'it'
        ? ((room.sniffBy && room.sniffBy[viewer.id]) || room.sniff)
        : null,
      result: room.result,
      youAre: viewer ? viewer.role : null,
      pendingCatch: room.pendingCatch
        ? {
            id: room.pendingCatch.id,
            byId: room.pendingCatch.byId,
            byName: room.pendingCatch.byName,
            targetId: room.pendingCatch.targetId,
            targetName: room.pendingCatch.targetName,
            distance: room.pendingCatch.distance,
            expiresAt: room.pendingCatch.expiresAt,
          }
        : null,
    };
  }
}

module.exports = { GameManager, Room, haversine, DEFAULT_CONFIG };
